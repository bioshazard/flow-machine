import { expect, test } from "bun:test";
import { AccessDenied } from "./context/index.ts";
import { t3Reader, t3Tools } from "./t3-tools.ts";

const signal = new AbortController().signal;
const auth = "Bearer mock-session-token";
const inputSchema = { type: "object", properties: { body: { type: "string" } } };
function host(result: () => unknown) {
  const calls: unknown[] = [];
  let connections = 0;
  let closed = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== auth) return new Response(null, { status: 401 });
      if (request.method === "DELETE" && request.headers.get("mcp-session-id") === "mock") {
        closed++;
        return new Response(null, { status: 204 });
      }
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = await request.json() as any;
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result }, { headers: { "mcp-session-id": "mock" } });
      switch (method) {
        case "initialize":
          connections++;
          return reply({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1" } });
        case "tools/list":
          return reply(params?.cursor === "more"
            ? { tools: [{ name: "future_tool", description: "Manage project pins", inputSchema }] }
            : { tools: [{ name: "read_issue", description: "Read an issue", inputSchema }], nextCursor: "more" });
        case "tools/call": {
          calls.push(params);
          const response = await result();
          return response instanceof Response ? response : reply(response);
        }
        default: return new Response(null, { status: 202 });
      }
    },
  });
  return { url: server.url.href, calls, connections: () => connections, closed: () => closed, [Symbol.dispose]: () => server.stop(true) };
}

test("discovery walks pages on a fresh session and returns schemas only for exact names", async () => {
  using mock = host(() => {});
  const tools = t3Tools(mock.url, auth, async () => { throw Error("unnecessary approval"); });
  const catalog: (readonly string[])[] = [];
  const search = (query: string) => tools.search(query, signal, names => catalog.push(names));
  expect(await search("")).toBe("read_issue\nfuture_tool");
  expect(await search("PROJECT pins")).toBe("future_tool · Manage project pins");
  expect(JSON.parse(await search("future_tool"))).toEqual({ name: "future_tool", description: "Manage project pins", inputSchema });
  expect(catalog).toEqual([["read_issue", "future_tool"], ["future_tool"], ["future_tool"]]);
  expect(mock.calls).toEqual([]);
  expect(mock.connections()).toBe(3);
  expect(mock.closed()).toBe(3);
});

test("only an advertised tool with approval for the exact input is dispatched", async () => {
  using mock = host(() => ({ structuredContent: { ok: true }, content: [] }));
  const approvals: unknown[] = [];
  const tools = t3Tools(mock.url, auth, async (name, args, stop) => {
    approvals.push([name, args.body, stop === signal]);
    const allow = args.body === "approved";
    args.body = "changed";
    return allow;
  });
  await expect(tools.call("missing", {}, signal)).rejects.toBeInstanceOf(AccessDenied);
  await expect(tools.call("future_tool", { body: "no" }, signal)).rejects.toBeInstanceOf(AccessDenied);
  expect(await tools.call("future_tool", { body: "approved" }, signal)).toBe('{"ok":true}');
  expect(approvals).toEqual([["future_tool", "no", true], ["future_tool", "approved", true]]);
  expect(mock.calls).toEqual([{ name: "future_tool", arguments: { body: "approved" } }]);
  expect(mock.closed()).toBe(3);
});

test("redacts and bounds tool text, suppresses private errors and never repeats a failed call", async () => {
  const content = [{ type: "text", text: auth + "x".repeat(50_000) }];
  using mock = host(() => mock.calls.length === 1 ? { content } : new Response(auth, { status: 503 }));
  const tools = t3Tools(mock.url, auth, async () => true);
  const result = await tools.call("future_tool", {}, signal);
  expect(result).not.toContain("mock-session-token");
  expect(result).toContain("[truncated]");
  expect(result.length).toBeLessThan(33_000);
  await expect(tools.call("future_tool", {}, signal)).rejects.toThrow(/^T3 tool request failed. Check the outcome before retrying\.$/);
  expect(mock.calls).toHaveLength(2);
});

test("the context adapter accepts structured or JSON text from its read grant only", async () => {
  using mock = host(() => mock.calls.length === 1 ? { structuredContent: { key: "1" }, content: [] }
    : { content: [{ type: "text", text: '{"key":"2"}' }] });
  const read = t3Reader(mock.url, auth);
  expect(await read("read_issue", { key: "1" }, signal)).toEqual({ key: "1" });
  expect(await read("read_issue", { key: "2" }, signal)).toEqual({ key: "2" });
  await expect(read("future_tool" as "read_issue", {}, signal)).rejects.toBeInstanceOf(AccessDenied);
  expect(mock.calls).toHaveLength(2);
});

test("a cancelled request cannot dispatch even when approval subsequently succeeds", async () => {
  using mock = host(() => {});
  const controller = new AbortController();
  const tools = t3Tools(mock.url, auth, async () => { controller.abort(Error("stopped")); return true; });
  await expect(tools.call("future_tool", {}, controller.signal)).rejects.toThrow("stopped");
  await expect(tools.search("", controller.signal)).rejects.toThrow("stopped");
  expect(mock.calls).toEqual([]);
  expect(mock.connections()).toBe(1);
});

test("same-origin redirects cannot replay requests carrying session credentials", async () => {
  using mock = host(() => new Response(null, { status: 307, headers: { location: "/elsewhere" } }));
  const tools = t3Tools(mock.url, auth, async () => true);
  await expect(tools.call("future_tool", {}, signal)).rejects.toThrow("T3 tool request failed");
  expect(mock.calls).toHaveLength(1);
});
