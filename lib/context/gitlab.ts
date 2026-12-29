import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AccessDenied, type Source } from "./index.ts";

const exec = promisify(execFile);

// A best-effort guard for credentials pasted into otherwise readable issues.
function redact(text: string) {
  if (/-----BEGIN .*PRIVATE KEY-----/.test(text)) return "[credential omitted]";
  return text.split("\n").map(line =>
    /(?:password|passwd|token|secret|api[-_ ]?key|authorization)["'`]?[ \t]*[:=]|\bBearer\s+\S+|\bglpat-/i.test(line)
      ? "[credential omitted]" : line).join("\n");
}

type Authorize = (argv: readonly string[], signal: AbortSignal) => Promise<boolean>;

// Construct the exact command before asking the host. Never pass a shell,
// authentication headers, debug flags or unfiltered GitLab responses to a scout.
async function get(endpoint: string, signal: AbortSignal, authorize?: Authorize) {
  signal.throwIfAborted();
  const args = ["api", "--hostname", "gitlab.com", "--method", "GET", endpoint];
  if (authorize && !await authorize(["glab", ...args], signal)) throw new AccessDenied("GitLab access denied.");
  signal.throwIfAborted();
  const { HOME, PATH, XDG_CONFIG_HOME, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS } = process.env;
  try {
    const { stdout } = await exec("glab", args, {
      cwd: "/", signal, timeout: 15_000, maxBuffer: 1_000_000,
      env: { HOME, PATH, XDG_CONFIG_HOME, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS, GLAB_PROMPT_DISABLED: "1" },
    });
    return JSON.parse(stdout);
  } catch {
    signal.throwIfAborted();
    // The original error can contain arbitrary response data and auth diagnostics.
    throw new Error("GitLab issue lookup failed. Check glab access to this project.");
  }
}

function projectPath(project: string) {
  const parts = project.split("/");
  if (parts.length < 2 || parts.some(p => !/^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(p))) {
    throw new Error("Expected a GitLab namespace/project.");
  }
  return "projects/" + encodeURIComponent(project);
}

export function gitlab(project: string, authorize?: Authorize): Source {
  const endpoint = projectPath(project) + "/issues";
  const prefix = "https://gitlab.com/" + project + "/-/";
  function issue(row: { iid: number; web_url: string; title: string }) {
    if (!Number.isSafeInteger(row?.iid) || row.iid < 1 || typeof row.title !== "string" ||
      !["issues/", "work_items/"].some(path => row.web_url === prefix + path + row.iid)) {
      throw new Error("Unexpected GitLab issue.");
    }
    return { ref: row.web_url, title: redact(row.title).slice(0, 256) };
  }
  async function readIssue(ref: string, signal: AbortSignal) {
    const iid = /^(?:issues|work_items)\/([1-9]\d{0,15})$/.exec(ref.slice(prefix.length))?.[1];
    if (!ref.startsWith(prefix) || !iid) throw new Error("Expected an issue URL from " + project + ".");
    const row = await get(endpoint + "/" + iid, signal, authorize);
    const hit = issue(row);
    if (String(row.iid) !== iid || (row.description != null && typeof row.description !== "string")) throw new Error("Unexpected GitLab issue.");
    const text = hit.title + "\n\n" + redact(row.description ?? "");
    return text.length > 32_000 ? text.slice(0, 31_980) + "\n[truncated]" : text;
  }
  return {
    id: "gitlab:" + project,
    singleIssue: { description: "Read a GitLab issue title and description in " + project + " by URL. Comments unavailable.", read: readIssue },
    description: "GitLab issues in " + project + ". Search open issues or use an empty query to list up to 20. Read by issue URL.",
    async search(query, signal) {
      if (query.length > 512) throw new Error("Shorten the GitLab search.");
      const params = new URLSearchParams({ state: "opened", per_page: "20" });
      if (query.trim()) params.set("search", query.trim());
      const rows = await get(endpoint + "?" + params, signal, authorize);
      if (!Array.isArray(rows)) throw new Error("Unexpected GitLab response.");
      return rows.slice(0, 20).map(issue);
    },
    read: readIssue,
  };
}

// Discovery is a separate host grant. A hit, copied URL or previous approval
// never authorizes the next command.
export function sessionGitlab(authorize: Authorize): Source {
  if (typeof authorize !== "function") throw new Error("GitLab discovery requires host authorization.");
  const readme = "blob/HEAD/README.md";
  return {
    id: "gitlab",
    description: "Search your GitLab.com projects by name. Read a project's README, open issue index or issue by URL. Each glab GET needs runtime permission.",
    async search(query, signal) {
      if (!query.trim() || query.length > 160) throw new Error("Supply a project name.");
      const params = new URLSearchParams({ membership: "true", simple: "true", per_page: "10", search: query.trim() });
      const rows = await get("projects?" + params, signal, authorize);
      if (!Array.isArray(rows)) throw new Error("Unexpected GitLab response.");
      return rows.slice(0, 10).flatMap(({ path_with_namespace: project }) => {
        projectPath(project);
        const prefix = "https://gitlab.com/" + project + "/-/";
        return [{ title: project + " README", ref: prefix + readme }, { title: project + " open issues", ref: prefix + "issues" }];
      });
    },
    async read(ref, signal) {
      const match = /^https:\/\/gitlab\.com\/(.+?)\/-\/(.+)$/.exec(ref);
      if (!match) throw new Error("Expected a GitLab project reference.");
      const [, project, resource] = match;
      const endpoint = projectPath(project);
      if (resource === readme) {
        const file = await get(endpoint + "/repository/files/README.md?ref=HEAD", signal, authorize);
        if (file?.file_path !== "README.md" || file.encoding !== "base64" || typeof file.content !== "string") {
          throw new Error("Unexpected GitLab file.");
        }
        return redact(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(file.content, "base64")));
      }
      const issues = gitlab(project, authorize);
      if (resource === "issues") {
        const hits = await issues.search!("", signal);
        return hits.map(hit => hit.title + " " + hit.ref).join("\n") || "No open issues.";
      }
      return issues.read(ref, signal);
    },
  };
}
