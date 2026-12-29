import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { type CreateElicitationRequest, type McpServer, RequestError } from "@agentclientprotocol/sdk";
import { ContentBlock, type McpServerStdio } from "@agentclientprotocol/sdk/experimental/v2";
import { MissingSession, NoModels, type Activity, type Backend, type Image, type Model, type Prompt, type Session,
  type StdioOffer, type StdioServer } from "../agent-session.ts";

type Open = {
  cwd: string; sessionId?: string; mcpServers?: (McpServer | McpServerStdio)[];
  configOptions?: { configId: string; value: unknown }[];
};

function stdioLookup(servers: Open["mcpServers"], signal: AbortSignal): StdioServer {
  const offers = new Map<string, StdioOffer | undefined>();
  for (const server of servers ?? []) {
    const { name } = server;
    if (!name.trim() || offers.has(name)) throw RequestError.invalidParams(null, "Expected unique MCP server names.");
    if (!("command" in server)) {
      offers.set(name, undefined);
      continue;
    }
    const { command, args = [], env = [] } = server;
    offers.set(name, { command, args, env: env.map(({ name, value }) => ({ name, value })) });
  }
  signal.addEventListener("abort", () => offers.clear(), { once: true });
  return name => offers.get(name);
}

type Connection = {
  cwd: string;
  app: Session;
  model: Model;
  turn?: AbortController;
  busy?: Promise<void>;
  lifetime: AbortController;
};

export function toolStart(event: Extract<Activity, { type: "tool"; status: "running" }>, clientName?: string) {
  // T3 replaces typed calls with generic labels such as "Read file".
  const kind = clientName === "t3-code" && event.input ? "other" : event.kind ?? "other";
  return { name: event.name ?? event.title, kind, rawInput: event.input };
}

function display(value: unknown) {
  return JSON.stringify(value).replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu,
    ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
}

type Invocation = { kind: "execute" | "other"; name?: string; title: string; rawInput: Record<string, unknown> };

function permission(sessionId: string, invocation: Invocation) {
  return {
    sessionId,
    toolCall: { toolCallId: crypto.randomUUID(), ...invocation },
    options: [
      { optionId: "allow_once", kind: "allow_once" as const, name: "Allow once" },
      { optionId: "reject_once", kind: "reject_once" as const, name: "Deny" },
    ],
  };
}

type AskPermission = (request: ReturnType<typeof permission>,
  options: { cancellationSignal: AbortSignal; stopWaitingOnCancel: boolean }) =>
  Promise<{ outcome: { outcome: string; optionId?: unknown } }>;

type ReviewClient = {
  request(method: "elicitation/create", form: CreateElicitationRequest,
    options: { cancellationSignal: AbortSignal; stopWaitingOnCancel: boolean }): Promise<unknown>;
};

async function choose(client: ReviewClient, sessionId: string, signal: AbortSignal, message: string, options: Parameters<NonNullable<Prompt["choose"]>>[1]) {
  // A workflow decision needs a person, even when the client auto-approves tools.
  const form = {
    mode: "form", sessionId, message,
    requestedSchema: {
      type: "object", required: ["decision"],
      properties: {
        decision: {
          type: "string", title: "Choose an option",
          oneOf: options.map(({ value, label }) => ({ const: value, title: label })),
        },
      },
    },
  } satisfies CreateElicitationRequest;
  const result = await client.request("elicitation/create", form, { cancellationSignal: signal, stopWaitingOnCancel: true });
  if (!result || typeof result !== "object" || !("action" in result) || result.action !== "accept" ||
      !("content" in result) || !result.content || typeof result.content !== "object") return;
  const decision = "decision" in result.content && result.content.decision;
  return options.find(o => o.value === decision)?.value;
}

function readPrompt(blocks: ContentBlock[], model: Model) {
  const texts: string[] = [], images: Image[] = [];
  let total = 0;
  for (const block of blocks) {
    if (ContentBlock.isText(block)) { texts.push(block.text); continue; }
    if (!ContentBlock.isImage(block)) throw RequestError.invalidParams(null, "Expected text or inline images.");
    if (!model.images) throw RequestError.invalidParams(null,
      `${model.name} does not accept images. Select a vision model and resend.`);
    const { data, mimeType } = block;
    // Match T3's attachment budget before decoding. Never dereference a URI or a path in the text.
    const bytes = Buffer.byteLength(data, "base64");
    total += bytes;
    if (bytes > 10 * 1024 * 1024 || total > 80 * 1024 * 1024) {
      throw RequestError.invalidParams(null, "Images must fit within 10 MiB each and 80 MiB per message.");
    }
    if (!/^image\/(png|jpe?g|gif|webp)$/i.test(mimeType) || !bytes || data.length % 4 !== 0 ||
        /[^a-zA-Z0-9+/=]|=(?!=?$)/.test(data)) {
      throw RequestError.invalidParams(null, "Expected an inline base64 PNG, JPEG, GIF or WebP image.");
    }
    images.push({ data, mimeType });
  }
  const input = texts.join("\n").trim();
  if (!input && !images.length) throw RequestError.invalidParams(null, "Empty prompt.");
  return { input, images };
}

export function createSessions(backend: Backend) {
  const sessions = new Map<string, Connection>();
  const opening = new Map<string, AbortController>();
  let clientName: string | undefined;
  function identify(name?: string) { clientName = name; }

  function get(id: string) {
    const session = sessions.get(id);
    if (!session || session.lifetime.signal.aborted) throw RequestError.sessionNotFound(id);
    return session;
  }

  async function close(id: string, drained?: Promise<void>) {
    const session = get(id);
    session.lifetime.abort();
    session.turn?.abort();
    if (drained) await drained;
    await session.busy;
    // A backend can emit terminal child updates while releasing its resources.
    try { await session.app.close(); }
    finally { sessions.delete(id); }
  }

  async function start({ cwd: path, sessionId: id, mcpServers, configOptions = [] }: Open,
    side: (sessionId: string, event: Activity) => void, ask: AskPermission, { background = false } = {}) {
    if (!isAbsolute(path)) throw RequestError.invalidParams(null, "Expected an absolute cwd.");
    if (new Set(configOptions.map(o => o.configId)).size !== configOptions.length) {
      throw RequestError.invalidParams(null, "Duplicate configuration option.");
    }
    const cwd = realpathSync(path);
    const sessionId = id ?? crypto.randomUUID();
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(sessionId)) {
      throw RequestError.sessionNotFound(sessionId);
    }
    if (sessions.has(sessionId) || opening.has(sessionId)) throw RequestError.invalidRequest(null, "Session already open.");
    const controller = new AbortController();
    opening.set(sessionId, controller);
    // An extension may wake the agent as soon as it opens. Replay history first.
    let pending: Activity[] | undefined = [];
    let app: Session | undefined;
    async function authorize(invocation: Invocation, signal: AbortSignal) {
      const stop = AbortSignal.any([signal, controller.signal]);
      if (pending || stop.aborted) return false;
      // The worker reports progress. Permission alone is not tool execution.
      try {
        const { outcome } = await ask(permission(sessionId, invocation), { cancellationSignal: stop, stopWaitingOnCancel: true });
        return !stop.aborted && outcome.outcome === "selected" && outcome.optionId === "allow_once";
      } catch { return false; }
    }
    try {
      app = await backend.open({ cwd, clientName, id: sessionId, resume: id !== undefined, signal: controller.signal, background,
        stdioServer: stdioLookup(mcpServers, controller.signal),
        async authorizeCommand(argv, signal) {
          if (!argv[0] || argv.some(arg => arg.includes("\0"))) return false;
          const command = argv.map(arg => /^[\w./:@+=,-]+$/.test(arg) ? arg : display(arg)).join(" ");
          return authorize({ kind: "execute", title: "Allow " + command + "?", rawInput: { command, argv: [...argv] } }, signal);
        },
        async authorizeTool(name, args, signal) {
          if (!name.trim() || /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(name)) return false;
          try {
            const input = display(args);
            return authorize({ kind: "other", name, title: "Allow " + name + " " + input + "?", rawInput: JSON.parse(input) }, signal);
          } catch { return false; }
        },
        emit(event) {
          if (pending) pending.push(event);
          else if (sessions.get(sessionId)?.app === app) side(sessionId, event);
        },
      });
      controller.signal.throwIfAborted();
      const selected = app.model;
      const model = app.models.find(m => m.id === selected);
      if (!model) throw RequestError.invalidRequest(null, `Saved model ${app.model} is unavailable.`);
      const session: Connection = { cwd, app, model, lifetime: controller };
      // Initial preferences are ordered. Ignore stale values and return the
      // actual selection, including any lock restored by the application.
      for (const { configId, value } of configOptions) await select(session, configId, value);
      controller.signal.throwIfAborted();
      sessions.set(sessionId, session);
      function activate() {
        for (const event of pending ?? []) side(sessionId, event);
        pending = undefined;
      }
      return { sessionId, session, activate };
    } catch (error) {
      controller.abort();
      await app?.close();
      if (error instanceof MissingSession) throw RequestError.sessionNotFound(sessionId);
      if (error instanceof NoModels) throw RequestError.authRequired(null, error.message);
      throw error;
    } finally { opening.delete(sessionId); }
  }

  async function exclusive<T>(session: Connection, work: () => Promise<T>) {
    if (session.busy) throw RequestError.invalidRequest(null, "Session is busy.");
    const done = Promise.withResolvers<void>();
    session.busy = done.promise;
    try { return await work(); }
    finally { session.busy = undefined; done.resolve(); }
  }

  async function select(session: Connection, configId: string, value: unknown) {
    const { app } = session;
    if (configId === "model") {
      const model = app.models.find(m => m.id === value);
      if (!model) return false;
      if (model !== session.model) {
        await app.setModel(model.id);
        session.model = model;
      }
      return true;
    }
    if (configId === "effort") {
      const effort = app.effort;
      if (!effort || typeof value !== "string" || !effort.options.some(o => o.id === value)) return false;
      if (effort.current === value) return true;
      if (effort.locked || !app.setEffort) return false;
      await app.setEffort(value);
      return true;
    }
    return false;
  }

  async function setOption(sessionId: string, configId: string, value: unknown) {
    const session = get(sessionId);
    return exclusive(session, async () => {
      if (!await select(session, configId, value)) {
        throw RequestError.invalidParams(null, configId === "effort" && session.app.effort?.locked
          ? "Effort is fixed for this session. Choose a different effort in a new session."
          : "Unknown configuration option or value.");
      }
      return session;
    });
  }

  function prepare(sessionId: string, prompt: ContentBlock[]) {
    const session = get(sessionId);
    if (session.busy) throw RequestError.invalidRequest(null, "Session is busy.");
    return readPrompt(prompt, session.model);
  }

  function run(client: ReviewClient, sessionId: string, input: ReturnType<typeof readPrompt>,
    request: AbortSignal, forms: boolean, send: (text: string) => void, cancelScope?: { background: boolean }) {
    const session = get(sessionId);
    return exclusive(session, async () => {
      const turn = new AbortController();
      session.turn = turn;
      const signal = AbortSignal.any([request, turn.signal]);
      // A detached task can still emit activity, but an old prompt cannot
      // append to a later reply or ask the operator for a decision.
      const current = () => session.turn === turn && !signal.aborted;
      const abort = () => { void session.app.abort(cancelScope); };
      signal.addEventListener("abort", abort, { once: true });
      try {
        signal.throwIfAborted();
        await session.app.prompt({
          ...input, signal, write(text) { if (text && current()) send(text); },
          choose: forms ? async (message, options) => {
            if (current()) return choose(client, sessionId, signal, message, options);
          } : undefined,
        });
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        signal.removeEventListener("abort", abort);
        session.turn = undefined;
      }
      return signal.aborted ? "cancelled" as const : "end_turn" as const;
    });
  }

  function disconnect({ signal }: { signal: AbortSignal }) {
    signal.addEventListener("abort", () => {
      for (const controller of opening.values()) controller.abort();
      for (const [id, session] of sessions) if (!session.lifetime.signal.aborted) void close(id);
    }, { once: true });
  }

  function cancel(id: string) {
    const session = sessions.get(id);
    if (session?.turn) session.turn.abort();
    else void session?.app.abort();
  }
  return { name: backend.name, identify, get clientName() { return clientName; },
    sessions, start, close, disconnect, cancel, setOption, prepare, run };
}

export type AcpSessions = ReturnType<typeof createSessions>;
export type { Connection, ReviewClient };
