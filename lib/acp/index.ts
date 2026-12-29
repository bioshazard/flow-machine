import { Readable, Writable } from "node:stream";
import { agent, ndJsonStream, PROTOCOL_VERSION, type AgentContext, type LoadSessionRequest,
  type NewSessionRequest, type SessionConfigOption } from "@agentclientprotocol/sdk";
import { agentProtocolRouter } from "@agentclientprotocol/sdk/experimental/v2";
import type { Backend } from "../agent-session.ts";
import { createSessions, toolStart, type Connection } from "./sessions.ts";
import { configOptions as selections } from "./models.ts";
import { createV2 } from "./v2.ts";

function configOptions(session: Connection): SessionConfigOption[] {
  return selections(session).map(({ configId, ...option }) => ({ id: configId, ...option }));
}

export function createAgent(backend: Backend) {
  const sessions = createSessions(backend);
  let forms = false;

  async function start(client: AgentContext, params: NewSessionRequest | LoadSessionRequest) {
    // V1 shares one timeline and one tool ID namespace across all workers.
    const workers = new Map<string, string>();
    const groups = new Set<string>();
    const { sessionId, session, activate } = await sessions.start(params, (sessionId, event) => {
      if (event.type === "context") return;
      if (event.type === "message") {
        void client.notify("session/update", { sessionId, update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: event.text },
        } }).catch(() => sessions.cancel(sessionId));
        return;
      }
      if (event.status === "joining" || event.status === "progress") return;
      if (event.type === "child") {
        if (event.status === "running" && event.group) {
          groups.add(event.id);
          return;
        }
        if (groups.delete(event.id)) return;
        if (event.status === "running") workers.set(event.id, event.title);
        else workers.delete(event.id);
      }
      const child = event.type === "tool" && event.childId;
      if (child && groups.has(child)) return;
      const worker = child && workers.get(child);
      const toolCallId = child ? child + ":" + event.id : event.id;
      void client.notify("session/update", { sessionId, update: event.status === "running" ? {
        sessionUpdate: "tool_call", toolCallId, status: "in_progress",
        title: worker && !event.title.startsWith(worker + " · ") ? worker + " · " + event.title : event.title,
        ...(event.type === "child" ? { kind: event.kind, rawInput: { question: event.question } } : toolStart(event, sessions.clientName)),
      } : {
        sessionUpdate: "tool_call_update", toolCallId,
        status: event.status === "completed" ? "completed" : "failed",
        rawOutput: event.type === "tool" ? event.report : undefined,
        content: [{ type: "content", content: { type: "text", text: ("report" in event && event.report) || event.status } }],
      } }).catch(() => sessions.cancel(sessionId));
    }, (request, options) => client.request("session/request_permission", request, options));
    try {
      for (const { role, text, images } of session.app.history) {
        const sessionUpdate = role === "user" ? "user_message_chunk" : "agent_message_chunk";
        if (text) await client.notify("session/update", { sessionId, update: {
          sessionUpdate, content: { type: "text", text },
        } });
        for (const { data, mimeType } of images ?? []) {
          await client.notify("session/update", { sessionId, update: {
            sessionUpdate, content: { type: "image", data, mimeType },
          } });
        }
      }
      await client.notify("session/update", { sessionId, update: {
        sessionUpdate: "available_commands_update", availableCommands: session.app.commands,
      } });
      activate();
      return { sessionId, configOptions: configOptions(session) };
    } catch (error) {
      await sessions.close(sessionId);
      throw error;
    }
  }

  const v1 = agent({ name: backend.name })
    .onConnect(sessions.disconnect)
    .onRequest("initialize", ({ params }) => {
      sessions.identify(params.clientInfo?.name);
      forms = !!params.clientCapabilities?.elicitation?.form;
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { close: {} } },
      };
    })
    .onRequest("session/new", ({ client, params }) => start(client, params))
    .onRequest("session/load", async ({ client, params }) => {
      const { configOptions } = await start(client, params);
      return { configOptions };
    })
    .onRequest("session/set_config_option", async ({ params }) => {
      const session = await sessions.setOption(params.sessionId, params.configId, params.value);
      return { configOptions: configOptions(session) };
    })
    .onRequest("session/close", ({ params }) => sessions.close(params.sessionId))
    .onNotification("session/cancel", ({ params }) => sessions.cancel(params.sessionId))
    .onRequest("session/prompt", async ({ client, params: { sessionId, prompt }, signal }) => {
      const input = sessions.prepare(sessionId, prompt);
      const stopReason = await sessions.run(client, sessionId, input, signal, forms, text => {
        void client.notify("session/update", { sessionId, update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text },
        } }).catch(() => sessions.cancel(sessionId));
      });
      return { stopReason };
    });
  return agentProtocolRouter().withV1(v1).withV2(createV2(sessions));
}

export async function serve(backend: Backend) {
  // Node and Bun declare different BYOB reader overloads for the same byte stream.
  const input = Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>;
  const stream = ndJsonStream(Writable.toWeb(process.stdout), input);
  const connection = createAgent(backend).connect(stream);
  await connection.closed;
}
