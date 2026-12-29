import { existsSync } from "node:fs";
import { MissingSession, NoModels, type Backend, type Message, type Prompt } from "../agent-session.ts";
import { start } from "./process.ts";

type PiModel = { provider: string; id: string; name: string; input: string[] };
type Content = string | ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string } | { type: "thinking" | "toolCall" })[];
type PiMessage = { role: string; content: Content; stopReason?: string; errorMessage?: string };
type State = { sessionId: string; sessionFile?: string; model?: PiModel };
type Dialog = { type: "extension_ui_request"; id: string; title: string; message: string; method: string; options: string[] };
type Event = Dialog
  | { type: "extension_error"; error: string }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string }
  | { type: "tool_execution_end"; toolCallId: string; isError: boolean }
  | { type: "message_update"; assistantMessageEvent: { type: string; delta: string } }
  | { type: "message_end"; message: PiMessage }
  | { type: "agent_settled"; aborted: boolean };

function messages({ role, content }: PiMessage): Message[] {
  if (role !== "assistant" && role !== "user") return [];
  if (typeof content === "string") return [{ role, text: content }];
  const text = content.flatMap(c => c.type === "text" ? [c.text] : []).join("");
  const images = content.flatMap(c => c.type === "image" ? [{ data: c.data, mimeType: c.mimeType }] : []);
  return text || images.length ? [{ role, text, ...(images.length && { images }) }] : [];
}

async function dialog(packet: Dialog, turn?: Prompt) {
  if (turn?.choose && !turn.signal.aborted) {
    if (packet.method === "confirm") {
      const answer = await turn.choose([packet.title, packet.message].join("\n"), [
        { value: "no", label: "Decline" }, { value: "yes", label: "Approve" },
      ]);
      return { confirmed: answer === "yes" && !turn.signal.aborted };
    }
    if (packet.method === "select") {
      const value = await turn.choose(packet.title, packet.options.map((label: string) => ({ value: label, label })));
      if (value && packet.options.includes(value) && !turn.signal.aborted) return { value };
    }
  }
  return { cancelled: true };
}

export function piRpc({ command, env }: { command: string[]; env?: NodeJS.ProcessEnv }): Backend {
  if (!command.length) throw new Error("Provide the Pi executable or launcher.");
  if (command.some(arg => /^(?:--(?:mode|session|session-id|no-session|fresh|continue|resume|fork)|-c|-r)(?:=|$)/.test(arg))) {
    throw new Error("The adapter supplies Pi mode and session identity.");
  }
  return { name: "pi-rpc", async open({ cwd, id, signal, emit, resume }) {
    signal.throwIfAborted();
    let active: { turn: Prompt; finish(error?: Error): void } | undefined;
    let streamed = false, error: Error | undefined;
    const rpc = start([...command, "--mode", "rpc", "--session-id", id], cwd, env, event, reason => active?.finish(reason));

    function notify(text: string) {
      if (active) active.turn.write(text);
      else emit({ type: "message", text });
    }
    function event(packet: Event) {
      switch (packet.type) {
        case "extension_ui_request":
          if (packet.method === "notify") notify(packet.message + "\n");
          if (["select", "confirm", "input", "editor"].includes(packet.method)) {
            void dialog(packet, active?.turn).catch(() => ({ cancelled: true })).then(result =>
              rpc.write({ type: "extension_ui_response", id: packet.id, ...result }));
          }
          break;
        case "extension_error":
          notify(`Pi extension failed: ${packet.error}\n`);
          break;
        case "tool_execution_start":
          emit({ type: "tool", id: packet.toolCallId, status: "running", title: packet.toolName });
          break;
        case "tool_execution_end":
          emit({ type: "tool", id: packet.toolCallId, status: packet.isError ? "failed" : "completed" });
          break;
        case "message_update": {
          const update = packet.assistantMessageEvent;
          if (update?.type === "text_delta" && active) {
            active.turn.write(update.delta);
            streamed = true;
          }
          break;
        }
        case "message_end": {
          const { message } = packet;
          if (message.role !== "assistant") break;
          // Idle extension wakeups have no ACP prompt. Emit a single full message.
          const text = !streamed && messages(message)[0]?.text;
          if (text) notify(text);
          streamed = false;
          error = message.stopReason === "error" ? new Error(message.errorMessage || "Pi model failed.") : undefined;
          break;
        }
        case "agent_settled":
          if (packet.aborted) error = new Error("Pi aborted the turn.");
          if (active) active.finish(error);
          else if (error) notify(error.message);
          error = undefined;
          streamed = false;
      }
    }

    let aborting: Promise<void> | undefined;
    function abort() {
      return aborting ??= rpc.request("abort", {}, 4000).then(() => {
        active?.finish(new Error("Pi aborted the turn."));
      }, () => rpc.close()).finally(() => { aborting = undefined; });
    }
    const stop = () => void rpc.close();
    signal.addEventListener("abort", stop, { once: true });
    try {
      const [state, available, menu, history] = await Promise.all([
        rpc.request<State>("get_state"), rpc.request<{ models: PiModel[] }>("get_available_models"),
        rpc.request<{ commands: { name: string; description?: string }[] }>("get_commands"),
        resume ? rpc.request<{ messages: PiMessage[] }>("get_messages") : undefined,
      ]);
      // --session-id performs an exact local lookup. A miss starts an unsaved
      // conversation, unlike --session which can offer a cross-project fork.
      if (state.sessionId !== id || (resume && (!state.sessionFile || !existsSync(state.sessionFile)))) {
        throw new MissingSession(id);
      }
      const key = (m: PiModel) => m.provider + "/" + m.id;
      const byId = new Map<string, PiModel>(available.models.map(m => [key(m), m]));
      const models = Array.from(byId, ([id, m]) => ({ id, name: m.name, images: m.input.includes("image") }));
      if (!models.length) throw new NoModels("Sign in to a Pi provider first.");
      let current = state.model ? key(state.model) : "";
      async function setModel(id: string) {
        const model = byId.get(id);
        if (!model) throw new Error("Unknown Pi model.");
        await rpc.request("set_model", { provider: model.provider, modelId: model.id });
        current = id;
      }
      if (!byId.has(current)) {
        if (resume) throw new NoModels("The saved Pi model is unavailable.");
        await setModel(models[0].id);
      }
      return {
        get model() { return current; },
        models, commands: menu.commands.map(({ name, description }) => ({ name, description: description || name })),
        history: history?.messages.flatMap(messages) ?? [],
        setModel, abort, close: rpc.close,
        async prompt(turn) {
          if (active) throw new Error("Pi turn already in progress.");
          turn.signal.throwIfAborted();
          const settled = Promise.withResolvers<Error | undefined>();
          active = { turn, finish: settled.resolve };
          turn.signal.addEventListener("abort", abort, { once: true });
          try {
            const result = await rpc.request<{ disposition: string }>("prompt", {
              message: turn.input, images: turn.images.map(image => ({ type: "image", ...image })),
            }, 300_000, turn.signal);
            // Extension slash commands can complete without an agent run.
            // A normal prompt is merely acknowledged until agent_settled.
            if (result?.disposition !== "handled") {
              const failure = await settled.promise;
              if (failure) throw failure;
            }
          } finally {
            turn.signal.removeEventListener("abort", abort);
            active = undefined;
            await aborting;
          }
        },
      };
    } catch (error) {
      await rpc.close();
      throw error;
    } finally {
      signal.removeEventListener("abort", stop);
    }
  } };
}
