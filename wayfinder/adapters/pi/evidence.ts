import { execFile } from "node:child_process";
import { publicPage } from "../../../lib/context/web.ts";
import { promisify } from "node:util";
import { obj, str } from "@earendil-works/pi-schema";
import type { AgentInitialState } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "../../../lib/runshape/core/index.ts";
import { gitEnvironment } from "../../../lib/subagents/adapters/git.ts";
import { projectPath } from "../../application/file-policy.ts";
import type { Meter } from "../../application/ports.ts";

export const researchTools: ToolDefinition[] = [
  { name: "list", description: "List committed file paths and exact approved page URLs.", parameters: obj({}) },
  { name: "read_source", description: "Read one exact committed file path or approved page URL.", parameters: obj({ path: str() }) },
];

export function approvedSources(values: readonly string[]) {
  if (values.length > 8) throw new Error("Use at most eight approved pages.");
  return values.map(value => {
    const u = new URL(value);
    if (u.protocol !== "https:" || u.port || u.username || u.password || u.search || u.hash ||
      !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) || /\.(local|localhost|internal)$/i.test(u.hostname)) {
      throw new Error("Use an exact public HTTPS page without credentials, query or fragment.");
    }
    return u.href;
  });
}

const exec = promisify(execFile);
export async function evidence(repo: string | undefined, pages: readonly string[], signal: AbortSignal, hooks: Meter,
  visible: (path: string) => boolean, safeText: (s: string) => boolean) {
  async function git(...args: string[]) {
    return (await exec("git", args, { cwd: repo, signal, maxBuffer: 8_000_000,
      env: { ...gitEnvironment(), GIT_NO_REPLACE_OBJECTS: "1" } })).stdout;
  }
  const commit = repo ? (await git("rev-parse", "--verify", "HEAD^{commit}")).trim() : undefined;
  const files = new Map<string, string>();
  const rows = commit ? (await git("ls-tree", "-rlz", commit)).split("\0") : [];
  for (const row of rows) {
    const match = /^100(?:644|755) blob ([a-f0-9]+) +(\d+)\t(.+)$/.exec(row);
    if (match && Number(match[2]) <= 64_000 && visible(match[3])) files.set(match[3], match[1]);
  }
  const read = new Set<string>();
  const tools: NonNullable<AgentInitialState["tools"]> = researchTools.map(tool => ({
    ...tool, label: tool.name,
    async execute(_, args) {
      const list = tool.name === "list";
      const path = files.has(args.path) && projectPath(args.path) ? args.path : undefined;
      const page = pages.includes(args.path);
      const finish = hooks.tool(tool.name, args, list
        ? { title: "List research sources", input: { scope: "committed files and approved pages" } }
        : path ? { title: "Read " + path, input: { path } }
        : { title: page ? "Read approved page" : "Read research source", input: { source: page ? "page" : "project" } });
      try {
        signal.throwIfAborted();
        let text: string;
        if (list) text = [...pages, ...files.keys()].join("\n").slice(0, 32_000) || "(none)";
        else {
          const path = args.path;
          const blob = files.get(path);
          if (!blob && !pages.includes(path)) throw new Error();
          text = blob ? await git("cat-file", "blob", blob) : await publicPage(path, signal);
          if (!text.trim() || !safeText(text)) throw new Error();
          read.add(path);
        }
        finish("completed", text, list ? `${files.size} committed files · ${pages.length} approved pages`
          : text.length + " characters returned");
        return { content: [{ type: "text", text }], details: undefined };
      } catch {
        finish(signal.aborted ? "cancelled" : "failed");
        signal.throwIfAborted();
        throw new Error("Unavailable source.");
      }
    },
  }));
  return { tools, cite(path: string) {
    if (!read.has(path)) throw new Error("Research must cite a source read in this invocation.");
    return files.has(path) ? path + "@" + commit : path;
  } };
}
