import { Client, StreamableHTTPClientTransport, type Tool } from "@modelcontextprotocol/client";
import type { AuthorizeTool } from "./agent-session.ts";
import { AccessDenied } from "./context/index.ts";
import type { T3Call } from "./context/t3.ts";
import type { HostTools } from "./host-tools.ts";

async function session(endpoint: string, authorization: string, signal: AbortSignal,
  use: (client: Client, tools: Tool[]) => Promise<string>) {
  signal.throwIfAborted();
  const client = new Client({ name: "flow-machine", version: "1" }, { inputRequired: { autoFulfill: false } });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { authorization }, redirect: "error" },
  });
  try {
    await client.connect(transport, { signal });
    // With no cursor, the SDK walks all pages of this session's catalogue.
    const { tools } = await client.listTools(undefined, { signal });
    signal.throwIfAborted();
    const result = await use(client, tools);
    return result.replaceAll(authorization.slice("Bearer ".length), "[redacted]");
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof AccessDenied) throw new AccessDenied("T3 tool not available or permission denied.");
    throw new Error("T3 tool request failed. Check the outcome before retrying.");
  } finally {
    // Closing the client alone only releases the local stream. A cleanup
    // failure cannot undo a confirmed write or change its reported outcome.
    await transport.terminateSession().catch(() => {});
    await client.close();
  }
}

function invoke(endpoint: string, authorization: string, name: string, args: Record<string, unknown>,
  signal: AbortSignal, authorize: AuthorizeTool) {
  return session(endpoint, authorization, signal, async (client, tools) => {
    const toolDefinition = tools.find(tool => tool.name === name);
    const input = JSON.stringify(args);
    if (!toolDefinition || await authorize(name, JSON.parse(input), signal) !== true) throw new AccessDenied();
    signal.throwIfAborted();
    // Passing the exact definition disables the SDK's refresh-and-retry path.
    const result = await client.callTool({ name, arguments: JSON.parse(input) }, { signal, toolDefinition });
    if (result.isError) throw new Error();
    const output = result.structuredContent ?? result.content.map(block =>
      block.type === "text" ? block.text : `[${block.type}]`).join("\n");
    return typeof output === "string" ? output : JSON.stringify(output);
  });
}

export function t3Tools(endpoint: string, authorization: string, authorize: AuthorizeTool): HostTools {
  function bounded(value: string) {
    return value.length > 32_000 ? value.slice(0, 32_000) + "\n[truncated]" : value;
  }
  return {
    async search(query, signal, matches) {
      let names: string[] = [];
      const result = await session(endpoint, authorization, signal, async (_, tools) => {
        const term = query.trim();
        const exact = tools.find(tool => tool.name === term);
        if (exact) {
          names = [exact.name];
          return JSON.stringify({ name: exact.name, description: exact.description, inputSchema: exact.inputSchema });
        }
        const words = term.toLowerCase().split(/\s+/);
        const lines = tools.flatMap(({ name, description }) => {
          const line = term ? name + " · " + (description ?? "") : name;
          if (!words.every(word => line.toLowerCase().includes(word))) return [];
          names.push(name);
          return [line];
        });
        return lines.join("\n") || (term ? "No matching T3 tools." : "");
      });
      matches?.(names.filter(name => !name.includes(authorization.slice("Bearer ".length))));
      return bounded(result);
    },
    async call(name, args, signal) {
      return bounded(await invoke(endpoint, authorization, name, args, signal, authorize));
    },
  };
}

// The context reader gets its own fixed grant. It cannot invoke the general host port.
export function t3Reader(endpoint: string, authorization: string): T3Call {
  return async (name, args, signal) => {
    const output = await invoke(endpoint, authorization, name, args, signal,
      async tool => ["list_issues", "read_issue", "pull_request_list", "pull_request_read"].includes(tool));
    try { return JSON.parse(output); }
    catch { throw new Error("Invalid T3 project response."); }
  };
}
