import { projectPath } from "../../application/file-policy.ts";
import { CommandFailure, type ArtifactInfo, type ToolDisplay } from "../../application/ports.ts";

// These counts describe the result sent to Pi, which can be a partial page.
export function readReport(text: string) {
  return text.length + (text.length === 1 ? " character returned" : " characters returned");
}

export function listReport(text: string) {
  const files = text === "(empty)" ? [] : text.split("\n").filter(line => line && line !== "(list truncated)");
  const count = files.length + (files.length === 1 ? " file listed" : " files listed");
  return [count, ...files.filter(projectPath).slice(0, 3)].join("\n");
}

// Use identifiers from the job's grants, never arbitrary model input.
export function lookupTool(action: "Load skill" | "Read planning ticket" | "Read decision", id?: string): ToolDisplay | undefined {
  if (!projectPath(id)) return;
  return { title: action + " · " + id, input: action === "Load skill" ? { name: id } : { id } };
}

export function projectTool(name: string, args: Record<string, unknown>, bunTest: readonly string[] | undefined, full: boolean,
  artifact?: ArtifactInfo): ToolDisplay | undefined {
  if (name === "check" || name === "test_file") {
    const focused = name === "test_file";
    const path = focused && projectPath(args.path) ? args.path : undefined;
    if (focused && (!path || !/\.(test|spec)\.[cm]?[jt]sx?$/.test(path))) return;
    const title = focused ? "Test" : full ? "Run full check" : "Run intermediate check";
    if (!bunTest || bunTest[3]?.length > 9) return { title, input: { scope: full ? "full" : "intermediate" } };
    const command = ["bun", ...bunTest.slice(1), ...(path ? ["./" + path] : [])].join(" ");
    return { title: title + " · " + (path ?? command), input: { command } };
  }
  if (artifact) {
    const copy = name === "copy_artifact";
    const target = copy ? args.destination : args.path;
    const path = projectPath(target) ? target : undefined;
    const { id, files } = artifact;
    const input: Record<string, string | number> = { id, files };
    if (path) input[copy ? "destination" : "path"] = path;
    if (!copy && typeof args.offset === "number") input.offset = args.offset;
    return { title: (copy ? "Copy " : "Read ") + id + (path ? " · " + path : ""), input };
  }
  if (name === "review_change") return { title: "Request spec and standards reviews", input: {} };
  if (name === "list" && !args.prefix) return { title: "List project files", input: { path: "." } };
  if (name === "read_review_file" && !args.path) return { title: "List review files", input: { path: "." } };
  if (name === "read_prototype" && !args.path) return { title: "List prototype files", input: { path: "." } };
  const path = name === "list" && typeof args.prefix === "string" ? args.prefix.replace(/\/$/, "") : args.path;
  if (!projectPath(path)) return;
  switch (name) {
    case "list": return { title: "List " + path, input: { path } };
    case "read": return { title: "Read " + path, input: { path } };
    case "read_review_file": return { title: "Review " + path, input: { path } };
    case "read_prototype": return { title: "Read prototype · " + path, input: { path } };
    case "edit": return { title: "Edit " + path, input: { path } };
    case "write": return { title: "Write " + path, input: { path } };
  }
}

export function workerError(error: unknown, bunTest: boolean) {
  if (!(error instanceof Error)) return;
  if (["Expected exactly one match.", "Symlinks are not supported.", "This path is ignored by Git.",
    "Expected a regular unlinked file.", "Invalid repository path.", "Check could not start."].includes(error.message)) {
    return error.message;
  }
  if (/^Check timed out after \d{1,2} minutes\.$/.test(error.message)) return error.message;
  if (error instanceof CommandFailure) {
    const diagnostic = /^([\w@./+-]{1,160})\(\d{1,7},\d{1,7}\): error TS\d{3,5}\b/m.exec(error.message);
    if (diagnostic && projectPath(diagnostic[1])) return diagnostic[0];
    const test = bunTest && /^\(fail\) [a-zA-Z][\w .>-]{0,110}(?: \[[\d.]+ms\])?$/m.exec(error.message);
    if (test && !/secret|token|password|credential|api.?key|bearer|\bsk-|gh[pousr]_|github_pat_|[a-z0-9]{24}/i.test(test[0])) return test[0];
  }
  if ("code" in error && (error.code === "ENOENT" || error.code === "EACCES" || error.code === "EEXIST")) return error.code;
}
