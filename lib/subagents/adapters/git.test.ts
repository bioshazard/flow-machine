import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSubagents } from "../runtime.ts";
import { repositoryTools } from "./files.ts";
import { gitEnvironment, gitWorkspaces } from "./git.ts";

let fixture: string;
let repo: string;
let artifacts: string;
function git(...args: string[]) {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}
beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), "pi-workspace-"));
  repo = join(fixture, "project with spaces");
  artifacts = join(fixture, "runs");
  mkdirSync(repo);
  git("init", "-q");
  writeFileSync(join(repo, "tracked"), "original\n");
  git("add", "tracked");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
});
afterEach(() => rmSync(fixture, { recursive: true, force: true }));

test("two workers isolate edits from a dirty parent and hand back applicable patches including new files", async () => {
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "tracked"), "staged");
  git("add", "tracked");
  writeFileSync(join(repo, "tracked"), "unstaged");
  const paths = new Set<string>();
  const runtime = createSubagents({
    profiles: { worker: { description: "write", writes: true } },
    workspaces: gitWorkspaces({ repo, artifacts }),
    async execute({ workspace, task }) {
      paths.add(workspace.cwd);
      const tools = repositoryTools(workspace, { write: true });
      const call = (name: string, args: object) => tools.find(t => t.name === name)!.execute("test", args);
      await call("edit", { path: "tracked", before: "original", after: task.task });
      await call("write", { path: "new/file", content: task.task });
      return "done";
    },
  });
  const results = await Promise.all(["first", "second"].map(task => runtime.spawn({ agent: "worker", task })));
  expect(paths.size).toBe(2);
  expect(git("show", ":tracked")).toBe("staged");
  expect(readFileSync(join(repo, "tracked"), "utf8")).toBe("unstaged");
  expect(git("status", "--porcelain")).toBe("MM tracked");
  expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  // Check against a pristine reference index, leaving the parent's dirty index intact.
  const env = { ...process.env, GIT_INDEX_FILE: join(fixture, "reference.index") };
  execFileSync("git", ["read-tree", base], { cwd: repo, env });
  for (const [index, result] of results.entries()) {
    expect(result.status).toBe("succeeded");
    const handoff = result.handoff!;
    expect(handoff.base).toBe(base);
    const patch = readFileSync(handoff.patch, "utf8");
    expect(patch).toContain("b/new/file");
    expect(patch).toContain(index === 0 ? "+first" : "+second");
    execFileSync("git", ["apply", "--cached", "--check", handoff.patch], { cwd: repo, env });
  }
});

test("a failed worker still hands off its partial patch, and an empty run leaves no artifacts", async () => {
  const runtime = createSubagents({
    profiles: { worker: { description: "write", writes: true } },
    workspaces: gitWorkspaces({ repo, artifacts }),
    async execute({ workspace, task }) {
      if (task.task === "fail") {
        writeFileSync(join(workspace.cwd, "partial"), "recover me");
        throw new Error("interrupted");
      }
    },
  });
  expect((await runtime.spawn({ agent: "worker", task: "empty" })).status).toBe("succeeded");
  expect(readdirSync(artifacts)).toHaveLength(0);
  const failed = await runtime.spawn({ agent: "worker", task: "fail" });
  expect(failed.status).toBe("failed");
  expect(readFileSync(failed.handoff!.patch, "utf8")).toContain("recover me");
  expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
});

test("scouts have no write or command tools and paths cannot traverse symlinks or Git metadata", async () => {
  const workspace = { cwd: repo, isolated: false };
  const tools = repositoryTools(workspace);
  expect(tools.map(t => t.name)).toEqual(["list", "read", "search"]);
  expect(() => repositoryTools(workspace, { write: true })).toThrow("isolated");
  symlinkSync(fixture, join(repo, "link"));
  writeFileSync(join(repo, ".gitignore"), ".env\n");
  writeFileSync(join(repo, ".env"), "private");
  for (const path of [".env", "../outside", "/etc/hosts", "link/outside", ".git/config"]) {
    await expect(tools.find(t => t.name === "read")!.execute("read", { path })).rejects.toThrow();
  }
});

test("named checks retain their original command and report diagnostics without the command line", async () => {
  const command: [string, ...string[]] = ["git", "diff", "--check"];
  const tools = repositoryTools({ cwd: repo, isolated: false }, { checks: { whitespace: command } });
  const check = tools.find(t => t.name === "check")!;
  command.splice(1, 2, "--version");
  const run = () => check.execute("test", { name: "whitespace" });
  expect((await run()).content).toEqual([{ type: "text", text: "Passed." }]);
  writeFileSync(join(repo, "tracked"), "trailing space \n");
  await expect(run()).rejects.toThrow(/^Check failed\.\ntracked:1:/);
});

test("the Git adapter chooses defaults and rejects unsafe or unknown workspace modes", () => {
  const git = gitWorkspaces({ repo, artifacts });
  const writer = { description: "edit", writes: true };
  expect(git.resolve(writer)).toBe("worktree");
  expect(git.resolve({ description: "read" })).toBe("shared");
  expect(() => git.resolve(writer, "shared")).toThrow("worktree");
  expect(() => git.resolve(writer, "transaction")).toThrow("Unknown");
});

test("the handoff remains recoverable after worktree removal and before the result is saved", async () => {
  const { recoverGit } = await import("./git.ts");
  const lease = await gitWorkspaces({ repo, artifacts }).open("worktree", "lost", new AbortController().signal);
  writeFileSync(join(lease.workspace.cwd, "new"), "precious");
  const first = await lease.finish();
  expect(first?.bytes).toBeGreaterThan(0);
  expect(await recoverGit({ repo, artifacts }, "lost")).toEqual(first);
  await expect(recoverGit({ repo: fixture, artifacts }, "lost")).rejects.toThrow("mismatch");
});

test("Git children cannot inherit the T3 bridge credentials", () => {
  const old = process.env.T3_ACP_MCP_AUTHORIZATION;
  try {
    process.env.T3_ACP_MCP_AUTHORIZATION = "Bearer test";
    expect(gitEnvironment().T3_ACP_MCP_AUTHORIZATION).toBeUndefined();
  } finally {
    if (old === undefined) delete process.env.T3_ACP_MCP_AUTHORIZATION;
    else process.env.T3_ACP_MCP_AUTHORIZATION = old;
  }
});
