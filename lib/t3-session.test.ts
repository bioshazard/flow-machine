import { expect, test } from "bun:test";
import { catalog } from "./context/index.ts";
import { t3Session } from "./t3-session.ts";

const host = {
  T3_ACP_MCP_NODE: process.execPath,
  T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:8888/mcp",
  T3_ACP_MCP_AUTHORIZATION: "Bearer stale",
};
function offer(token: string, endpoint = host.T3_ACP_MCP_ENDPOINT) {
  return {
    command: process.execPath, args: ["acp-mcp-bridge"],
    env: [
      { name: "T3_ACP_MCP_ENDPOINT", value: endpoint },
      { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer " + token },
    ],
  };
}

test("access needs a matching host, bridge and unambiguous session credentials", () => {
  const valid = offer("session");
  expect(t3Session(undefined, undefined, host)).toBeUndefined();
  expect(t3Session(() => valid, undefined, {})).toBeUndefined();
  const readOnly = t3Session(() => valid, undefined, host);
  expect(readOnly?.sources).toHaveLength(2);
  expect(readOnly?.tools).toBeUndefined();
  for (const invalid of [
    { command: "/tmp/client" }, { args: ["other"] }, { env: [] }, { env: [valid.env[0]] },
    { env: [...valid.env, ...valid.env] }, { env: offer("invalid\nheader").env },
    { env: [{ ...valid.env[0], value: "https://other.example/mcp" }, valid.env[1]] },
  ]) expect(t3Session(() => ({ ...valid, ...invalid }), undefined, host)).toBeUndefined();
});

test("concurrent sessions send the same session's bearer for scout reads and approved host writes", async () => {
  const calls: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const { id, method, params } = await req.json() as any;
    if (id === undefined) return new Response(null, { status: 202 });
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} },
      serverInfo: { name: "test", version: "1" } });
    if (method === "tools/list") return reply({ tools: ["list_issues", "create_issue"].map(name => ({ name, inputSchema: { type: "object" } })) });
    if (method !== "tools/call") return new Response(null, { status: 400 });
    const { name, arguments: args } = params;
    calls.push([req.headers.get("authorization"), name, args.query ?? args.title].join(" "));
    return reply({ content: [], structuredContent: name === "list_issues" ? { issues: [] } : { key: "4" } });
  } });
  try {
    const endpoint = server.url.href;
    const signal = new AbortController().signal;
    await Promise.all(["first", "second"].map(async token => {
      const session = t3Session(name => name === "t3-code" ? offer(token, endpoint) : undefined,
        async (name, args) => name === "create_issue" && args.title === token, { ...host, T3_ACP_MCP_ENDPOINT: endpoint })!;
      expect(JSON.stringify(catalog(session.sources))).not.toContain(token);
      expect(await session.sources[0].search!(token, signal)).toEqual([]);
      expect(await session.tools!.call("create_issue", { title: token }, signal)).toContain('"key":"4"');
    }));
    expect(calls.sort()).toEqual(["Bearer first create_issue first", "Bearer first list_issues first",
      "Bearer second create_issue second", "Bearer second list_issues second"]);
  } finally { server.stop(true); }
});
