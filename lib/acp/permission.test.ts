import { expect, test } from "bun:test";
import { client, ndJsonStream, type RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { client as v2, type RequestPermissionRequest as RequestV2 } from "@agentclientprotocol/sdk/experimental/v2";
import type { AuthorizeCommand, AuthorizeTool } from "../agent-session.ts";
import { createAgent } from "./index.ts";

const argv = ["glab", "issue", "list", "--search", 'a "quoted"\nvalue', ""];
const command = 'glab issue list --search "a \\"quoted\\"\\nvalue" ""';
const signal = new AbortController().signal;

function fixture() {
  const input = new TransformStream<Uint8Array>(), output = new TransformStream<Uint8Array>();
  let authorize: AuthorizeCommand;
  let tool: AuthorizeTool;
  createAgent({
    name: "test",
    async open({ authorizeCommand, authorizeTool }) {
      authorize = authorizeCommand!;
      tool = authorizeTool!;
      return {
        model: "test", models: [{ id: "test", name: "Test", images: false }], commands: [], history: [],
        async prompt() {}, async setModel() {}, abort() {}, close() {},
      };
    },
  }).connect(ndJsonStream(output.writable, input.readable));
  return { stream: ndJsonStream(input.writable, output.readable), get authorize() { return authorize; }, get tool() { return tool; } };
}

const name = "example.issue";
const args = { number: 3, filters: ["new\nline", "a\u202eb"] };
const title = 'Allow example.issue {"number":3,"filters":["new\\nline","a\\u202eb"]}?';

test("ACP v1 authorizes one exact host tool call without sharing connection details", async () => {
  const f = fixture();
  const calls: RequestPermissionRequest[] = [];
  const peer = client().onNotification("session/update", () => {})
    .onRequest("session/request_permission", ({ params }) => {
      calls.push(params);
      return { outcome: { outcome: "selected", optionId: calls.length === 1 ? "allow_once" : "reject_once" } };
    }).connect(f.stream);
  try {
    await peer.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const { sessionId } = await peer.agent.request("session/new", { cwd: process.cwd(), mcpServers: [
      { name: "example", command: "/test/bridge", args: [], env: [{ name: "TOKEN", value: "private" }] },
    ] });
    expect(await f.tool(name, args, signal)).toBe(true);
    expect(await f.tool(name, args, signal)).toBe(false);
    expect(calls[0]).toMatchObject({ sessionId, toolCall: { kind: "other", name, title, rawInput: args } });
    expect(JSON.stringify(calls)).not.toContain("private");
    expect(calls[0].toolCall.toolCallId).not.toBe(calls[1].toolCall.toolCallId);
    expect(await f.tool("bad\nname", args, signal)).toBe(false);
    await peer.agent.request("session/close", { sessionId });
    expect(await f.tool(name, args, signal)).toBe(false);
    expect(calls).toHaveLength(2);
  } finally { peer.close(); }
});

test("ACP v2 host tool approval fails closed on cancellation and a late allow_once", async () => {
  const f = fixture();
  const calls: RequestV2[] = [];
  const waiting = Promise.withResolvers<void>(), late = Promise.withResolvers<void>();
  const peer = v2().onNotification("session/update", () => {})
    .onRequest("session/request_permission", async ({ params }) => {
      calls.push(params);
      if (calls.length === 2) return { outcome: { outcome: "cancelled" } };
      if (calls.length === 3) { waiting.resolve(); await late.promise; }
      return { outcome: { outcome: "selected", optionId: "allow_once" } };
    }).connect(f.stream);
  try {
    await peer.agent.request("initialize", { protocolVersion: 2, info: { name: "test", version: "1" }, capabilities: {} });
    const { sessionId } = await peer.agent.request("session/new", { cwd: process.cwd() });
    expect(await f.tool(name, args, signal)).toBe(true);
    expect(calls[0]).toMatchObject({ sessionId, title,
      subject: { type: "tool_call", toolCall: { kind: "other", name, title, rawInput: args } },
    });
    expect(await f.tool(name, args, signal)).toBe(false);
    const caller = new AbortController();
    const pending = f.tool(name, args, caller.signal);
    await waiting.promise;
    caller.abort();
    expect(await pending).toBe(false);
    expect(await f.tool(name, args, caller.signal)).toBe(false);
    expect(calls).toHaveLength(3);
  } finally { late.resolve(); peer.close(); }
});

test("ACP v1 asks for each invocation and rejects stale callbacks even after a session reload", async () => {
  const f = fixture();
  const calls: RequestPermissionRequest[] = [];
  const peer = client().onNotification("session/update", () => {})
    .onRequest("session/request_permission", ({ params }) => {
      calls.push(params);
      if (calls.length === 4) throw new Error("Permission unavailable");
      return { outcome: { outcome: "selected", optionId: ["allow_once", "reject_once", "other"][calls.length - 1] } };
    }).connect(f.stream);
  try {
    await peer.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const cwd = process.cwd();
    const { sessionId } = await peer.agent.request("session/new", { cwd, mcpServers: [] });
    const first = f.authorize;
    for (const answer of [true, false, false, false]) expect(await first(argv, signal)).toBe(answer);
    expect(calls[0]).toMatchObject({ sessionId,
      toolCall: { kind: "execute", title: "Allow " + command + "?", rawInput: { command, argv } },
      options: [{ kind: "allow_once" }, { kind: "reject_once" }],
    });
    expect(new Set(calls.map(c => c.toolCall.toolCallId)).size).toBe(4);
    await peer.agent.request("session/close", { sessionId });
    await peer.agent.request("session/load", { cwd, mcpServers: [], sessionId });
    expect(await first(argv, signal)).toBe(false);
    expect(calls).toHaveLength(4);
  } finally { peer.close(); }
});

test("ACP v2 sends a tool call subject and revokes pending permission on caller abort and session close", async () => {
  const f = fixture();
  const calls: RequestV2[] = [];
  const waiting = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const late = Promise.withResolvers<void>();
  const peer = v2().onNotification("session/update", () => {})
    .onRequest("session/request_permission", async ({ params }) => {
      calls.push(params);
      if (calls.length === 2) return { outcome: { outcome: "cancelled" } };
      if (calls.length > 2) {
        waiting[calls.length - 3].resolve();
        await late.promise;
      }
      return { outcome: { outcome: "selected", optionId: "allow_once" } };
    }).connect(f.stream);
  try {
    await peer.agent.request("initialize", { protocolVersion: 2, info: { name: "test", version: "1" }, capabilities: {} });
    const { sessionId } = await peer.agent.request("session/new", { cwd: process.cwd() });
    expect(await f.authorize(argv, signal)).toBe(true);
    expect(calls[0]).toMatchObject({ sessionId, title: "Allow " + command + "?",
      subject: { type: "tool_call", toolCall: { kind: "execute", rawInput: { command, argv } } },
      options: [{ kind: "allow_once" }, { kind: "reject_once" }],
    });
    expect(await f.authorize(argv, signal)).toBe(false);
    const caller = new AbortController();
    const first = f.authorize(argv, caller.signal);
    await waiting[0].promise;
    caller.abort();
    expect(await first).toBe(false);
    expect(await f.authorize(argv, caller.signal)).toBe(false);
    const second = f.authorize(argv, signal);
    await waiting[1].promise;
    await peer.agent.request("session/close", { sessionId });
    expect(await second).toBe(false);
    expect(calls).toHaveLength(4);
  } finally { late.resolve(); peer.close(); }
});
