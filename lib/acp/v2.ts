import {
  agent, assertSupportedMcpServers, McpServer, PROTOCOL_VERSION, RequestError, type AgentContext, type NewSessionRequest,
  type ResumeSessionRequest, type SessionUpdate, type StateUpdate,
} from "@agentclientprotocol/sdk/experimental/v2";
import { toolStart, type AcpSessions, type ReviewClient } from "./sessions.ts";
import { configOptions } from "./models.ts";
import type { Activity } from "../agent-session.ts";

const mcp = { stdio: {} };

function notify(client: AgentContext, sessionId: string, update: SessionUpdate) {
  return client.notify("session/update", { sessionId, update });
}

const idle = {
  end_turn: { state: "idle", stopReason: "end_turn" },
  cancelled: { state: "idle", stopReason: "cancelled" },
  error: { state: "idle", stopReason: "error" },
} as const;

// A change to the background list never starts or finishes a parent turn.
function activity(client: AgentContext, clientName?: string) {
  const active = new Map<string, Set<string>>();
  const detached = new Set<string>();
  let running = false;
  function state(sessionId: string, update: StateUpdate = running ? { state: "running" } : { state: "idle" }) {
    running = update.state === "running";
    return notify(client, sessionId, { sessionUpdate: "state_update", ...update,
      background: Array.from(detached, sessionId => ({ type: "subagent" as const, sessionId })) });
  }

  // The SDK serializes notifications. Announce each child before addressing
  // it or putting it in the parent's complete background snapshot.
  async function child(parent: string, event: Activity) {
    if (event.type === "context") {
      const { used, size, childId } = event;
      if (childId !== undefined && !active.has(childId)) return;
      if (!Number.isSafeInteger(used) || !Number.isSafeInteger(size) || size <= 0 || used < 0 || used > size) return;
      return notify(client, childId ?? parent, { sessionUpdate: "usage_update", used, size });
    }
    if (event.type === "message") {
      return notify(client, parent, { sessionUpdate: "agent_message", messageId: crypto.randomUUID(),
        content: [{ type: "text", text: event.text }] });
    }
    if (event.type === "tool") {
      const owner = event.childId === undefined ? undefined : active.get(event.childId);
      if (event.childId !== undefined && !owner) return;
      if (event.status === "progress") {
        if (!owner?.has(event.id)) return;
        return notify(client, event.childId, { sessionUpdate: "tool_call_update", toolCallId: event.id, title: event.title });
      }
      if (event.status === "running") owner?.add(event.id);
      else owner?.delete(event.id);
      return notify(client, event.childId ?? parent, { sessionUpdate: "tool_call_update", toolCallId: event.id,
        ...(event.status === "running" ? {
          ...toolStart(event, clientName), title: event.title, status: "in_progress",
        } : {
          status: event.status, rawOutput: event.report,
          content: event.report ? [{ type: "content", content: { type: "text", text: event.report } }] : undefined,
        }) });
    }
    const id = event.id;
    const updates = [];
    if (event.status === "running") {
      if (id === parent || active.has(id)) return;
      if (event.parentId !== undefined && !active.has(event.parentId)) return;
      const owner = event.parentId ?? parent;
      active.set(id, new Set());
      updates.push(notify(client, owner, { sessionUpdate: "subagent_update", sessionId: id, title: event.title,
        state: { state: "running", background: [] } }));
      updates.push(notify(client, id, { sessionUpdate: "session_message", messageId: crypto.randomUUID(),
        senderSessionId: owner, content: [{ type: "text", text: event.question }] }));
      if (event.background && owner === parent) {
        detached.add(id);
        updates.push(state(parent));
      }
    } else {
      if (!active.has(id)) return;
      if (event.status === "completed") {
        updates.push(notify(client, id, { sessionUpdate: "agent_message",
          messageId: crypto.randomUUID(), content: [{ type: "text", text: event.report }] }));
      }
      // Joining keeps the child running. The parent now waits for it directly.
      if (event.status !== "joining") {
        active.delete(id);
        const result = event.status === "completed" ? idle.end_turn : event.status === "cancelled" ? idle.cancelled : idle.error;
        updates.push(notify(client, id, { sessionUpdate: "state_update", ...result, background: [] }));
      }
      if (detached.delete(id)) updates.push(state(parent));
    }
    return Promise.all(updates);
  }
  return { state, child };
}

export function createV2(sessions: AcpSessions) {
  let forms = false;
  const queues = new Map<string, {
    done: Promise<void>; cancelled: AbortController; receipts: Map<string, Promise<{ messageId: string }>>;
    reply?: string;
    state: ReturnType<typeof activity>["state"];
  }>();

  async function start(client: AgentContext, params: NewSessionRequest | ResumeSessionRequest) {
    const resume = "sessionId" in params;
    if (resume && params.replayFrom && params.replayFrom.type !== "start") throw RequestError.invalidParams();
    if (params.configOptions?.some(option => option.type !== "id")) throw RequestError.invalidParams();
    const { state, child } = activity(client, sessions.clientName);
    assertSupportedMcpServers(params.mcpServers, mcp);
    const mcpServers = params.mcpServers?.filter(McpServer.isStdio);
    const { sessionId, session, activate } = await sessions.start({ ...params, mcpServers }, (id, event) => {
      const queue = queues.get(id);
      // A parent step separates replies. Activity inside a child belongs to its own timeline.
      if (queue && (event.type === "message" ||
        (event.type === "tool" && !event.childId && event.status === "running"))) queue.reply = undefined;
      void child(id, event).catch(() => sessions.cancel(id));
    }, ({ sessionId, toolCall, options }, cancel) => client.request("session/request_permission", {
      sessionId, title: toolCall.title, subject: { type: "tool_call", toolCall }, options,
    }, cancel), { background: true });
    try {
      const availableCommands = session.app.commands.map(({ input, ...command }) => ({
        ...command, type: "command" as const, input: input && { type: "text" as const, ...input },
      }));
      if (resume) {
        if (params.replayFrom) {
          for (const [i, { role, text, images }] of session.app.history.entries()) {
            const message = {
              messageId: `history-${i}`,
              content: [...(text ? [{ type: "text" as const, text }] : []),
                ...(images ?? []).map(image => ({ type: "image" as const, ...image }))],
            };
            await notify(client, sessionId, role === "user" ? { sessionUpdate: "user_message", ...message }
              : { sessionUpdate: "agent_message", ...message });
          }
          await notify(client, sessionId, { sessionUpdate: "replay_complete" });
        }
        await state(sessionId);
      }
      // T3 takes its command menu from updates, even for v2 setup responses.
      await notify(client, sessionId, { sessionUpdate: "available_commands_update", availableCommands });
      queues.set(sessionId, { state, done: Promise.resolve(), cancelled: new AbortController(), receipts: new Map() });
      activate();
      return { sessionId, configOptions: configOptions(session), availableCommands };
    } catch (error) {
      await sessions.close(sessionId);
      throw error;
    }
  }

  function cancel(id: string) {
    const queue = queues.get(id);
    if (!queue) return;
    // This signal covers the foreground job and all uninserted prompts.
    // Listed background children live until joined, invalidated or closed.
    queue.cancelled.abort();
    queue.cancelled = new AbortController();
  }

  return agent({ name: sessions.name })
    .onConnect(sessions.disconnect)
    .onRequest("initialize", ({ params }) => {
      sessions.identify(params.info?.name);
      forms = !!params.capabilities?.elicitation?.form;
      return { protocolVersion: PROTOCOL_VERSION, info: { name: sessions.name, version: "dev" },
        capabilities: { session: { prompt: { image: {} }, mcp } } };
    })
    .onRequest("session/new", ({ client, params }) => start(client, params))
    .onRequest("session/resume", async ({ client, params }) => {
      const { configOptions, availableCommands } = await start(client, params);
      return { configOptions, availableCommands };
    })
    .onRequest("session/list", () => ({
      sessions: Array.from(sessions.sessions, ([sessionId, { cwd }]) => ({ sessionId, cwd })),
    }))
    .onRequest("session/set_config_option", async ({ params }) => {
      if (params.type !== "id") throw RequestError.invalidParams();
      const session = await sessions.setOption(params.sessionId, params.configId, params.value);
      return { configOptions: configOptions(session) };
    })
    .onRequest("session/close", async ({ params: { sessionId } }) => {
      cancel(sessionId);
      const queue = queues.get(sessionId);
      queues.delete(sessionId);
      await sessions.close(sessionId, queue?.done);
    })
    .onNotification("session/cancel", ({ params }) => cancel(params.sessionId))
    .onRequest("session/prompt", ({ client, params: { sessionId, prompt, idempotencyKey } }) => {
      const queue = queues.get(sessionId);
      if (!queue) throw RequestError.sessionNotFound(sessionId);
      const prior = idempotencyKey != null && queue.receipts.get(idempotencyKey);
      if (prior) return prior;
      const signal = queue.cancelled.signal;
      const receipt = Promise.withResolvers<{ messageId: string }>();
      if (idempotencyKey != null) queue.receipts.set(idempotencyKey, receipt.promise);
      // V2 acknowledges insertion immediately. The session becomes idle after the agent and review finish.
      queue.done = queue.done.then(async () => {
        if (signal.aborted) throw RequestError.requestCancelled();
        const input = sessions.prepare(sessionId, prompt);
        const messageId = crypto.randomUUID();
        queue.reply = undefined;
        await notify(client, sessionId, { sessionUpdate: "user_message", messageId, content: prompt });
        receipt.resolve({ messageId });
        await queue.state(sessionId, { state: "running" });
        let state: StateUpdate;
        try {
          // Clients append by ID. A form ends the current stream.
          const review: ReviewClient = client;
          const stopReason = await sessions.run({
            request(method, form, options) {
              queue.reply = undefined;
              return review.request(method, form, options);
            },
          }, sessionId, input, signal, forms, text => {
            queue.reply ??= crypto.randomUUID();
            void notify(client, sessionId, { sessionUpdate: "agent_message_chunk", messageId: queue.reply,
              content: { type: "text", text } }).catch(() => cancel(sessionId));
          }, { background: false });
          state = idle[stopReason];
        } catch (error) {
          state = { ...idle.error, error: { code: -32603, message: String(error) } };
        }
        await queue.state(sessionId, state);
      }).catch(error => {
        if (idempotencyKey != null) queue.receipts.delete(idempotencyKey);
        receipt.reject(error);
      });
      return receipt.promise;
    });
}
