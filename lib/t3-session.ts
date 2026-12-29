import { isAbsolute } from "node:path";
import type { AuthorizeTool, StdioServer } from "./agent-session.ts";
import { t3Reader, t3Tools } from "./t3-tools.ts";
import { t3Sources } from "./context/t3.ts";

// T3 can multiplex sessions in one ACP process. Trust only the host's helper
// and endpoint, but authenticate with the individual session's offer.
export function t3Session(server?: StdioServer, authorize?: AuthorizeTool, host = process.env) {
  const offer = server?.("t3-code");
  const node = host.T3_ACP_MCP_NODE;
  const entry = host.T3_ACP_MCP_ENTRYPOINT;
  const endpoint = host.T3_ACP_MCP_ENDPOINT;
  if (!offer || !node || !isAbsolute(node) || offer.command !== node || !endpoint || (entry && !isAbsolute(entry))) return;
  const prefix = entry ? [entry] : [];
  const bridge = [...prefix, "acp-mcp-bridge"];
  if (offer.args.length !== bridge.length || bridge.some((arg, i) => offer.args[i] !== arg)) return;
  const value = (key: string) => {
    const items = offer.env.filter(item => item.name === key);
    return items.length === 1 ? items[0].value : undefined;
  };
  const authorization = value("T3_ACP_MCP_AUTHORIZATION");
  if (value("T3_ACP_MCP_ENDPOINT") !== endpoint || !authorization || !/^Bearer [^\s\0]+$/.test(authorization)) return;

  return {
    sources: t3Sources(t3Reader(endpoint, authorization)),
    tools: authorize && t3Tools(endpoint, authorization, authorize),
  };
}
