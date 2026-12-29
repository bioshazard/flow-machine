import { expect, test } from "bun:test";
import { client, ndJsonStream, type McpServer } from "@agentclientprotocol/sdk";
import { client as v2 } from "@agentclientprotocol/sdk/experimental/v2";
import type { StdioServer } from "../agent-session.ts";
import { createAgent } from "./index.ts";

const cwd = process.cwd();
const offer = { command: "/test/bridge", args: ["serve"], env: [{ name: "SESSION", value: "first" }] };
const server = { name: "example", ...offer };

function fixture() {
  const input = new TransformStream<Uint8Array>(), output = new TransformStream<Uint8Array>();
  const lookups: StdioServer[] = [];
  createAgent({
    name: "test",
    async open({ stdioServer }) {
      lookups.push(stdioServer!);
      return {
        model: "test", models: [{ id: "test", name: "Test", images: false }], commands: [], history: [],
        async prompt() {}, async setModel() {}, abort() {}, close() {},
      };
    },
  }).connect(ndJsonStream(output.writable, input.readable));
  return { stream: ndJsonStream(input.writable, output.readable), lookups };
}

test("ACP v1 exposes only named stdio offers and load cannot revive old credentials", async () => {
  const { stream, lookups } = fixture();
  const peer = client().onNotification("session/update", () => {}).connect(stream);
  try {
    await peer.agent.request("initialize", { protocolVersion: 1 });
    const remote = { type: "http" as const, name: "web", url: "https://example.org", headers: [] };
    const mcpServers: McpServer[] = [server, remote];
    const { sessionId } = await peer.agent.request("session/new", { cwd, mcpServers });
    expect(lookups[0]("example")).toEqual(offer);
    expect(lookups[0]("web")).toBeUndefined();
    expect(lookups[0]("Example")).toBeUndefined();
    await peer.agent.request("session/close", { sessionId });
    await peer.agent.request("session/load", { cwd, sessionId, mcpServers: [{ ...server, env: [] }] });
    expect(lookups[0]("example")).toBeUndefined();
    expect(lookups[1]("example")).toEqual({ ...offer, env: [] });
    expect(await peer.agent.request("session/new", {
      cwd, mcpServers: [server, { ...remote, name: server.name }],
    }).catch(error => error)).toMatchObject({ code: -32602 });
    expect(lookups).toHaveLength(2);
  } finally { peer.close(); }
});

test("ACP v2 scopes stdio offers to each open and uses the complete replacement set on resume", async () => {
  const { stream, lookups } = fixture();
  const peer = v2().onNotification("session/update", () => {}).connect(stream);
  try {
    const { capabilities } = await peer.agent.request("initialize", {
      protocolVersion: 2, info: { name: "test", version: "1" }, capabilities: {},
    });
    expect(capabilities?.session?.mcp).toEqual({ stdio: {} });
    const first = { ...server, type: "stdio" as const };
    const second = { type: "stdio" as const, name: server.name, command: "/test/other" };
    const { sessionId } = await peer.agent.request("session/new", { cwd, mcpServers: [first] });
    await peer.agent.request("session/new", { cwd, mcpServers: [second] });
    expect(lookups[0]("example")).toEqual(offer);
    expect(lookups[1]("example")).toEqual({ command: second.command, args: [], env: [] });
    await peer.agent.request("session/close", { sessionId });
    await peer.agent.request("session/resume", { cwd, sessionId, mcpServers: [{ ...first, name: "fresh" }] });
    expect(lookups[0]("example")).toBeUndefined();
    expect(lookups[1]("example")?.command).toBe(second.command);
    expect(lookups[2]("example")).toBeUndefined();
    expect(lookups[2]("fresh")).toEqual(offer);
    expect(await peer.agent.request("session/new", { cwd, mcpServers: [first, second] })
      .catch(error => error)).toMatchObject({ code: -32602 });
    expect(lookups).toHaveLength(3);
  } finally { peer.close(); }
});
