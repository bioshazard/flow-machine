import { execFile } from "node:child_process";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Workspaces } from "../runtime.ts";

const exec = promisify(execFile);
export type Checkout = { cwd: string; isolated: boolean };
export type GitHandoff = { base: string; patch: string; bytes: number };

export function gitEnvironment() {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  // An inherited hook environment must not redirect the child to the caller's index.
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[key];
  // Git subprocesses have no use for the host's T3 session credentials.
  for (const key of Object.keys(env)) if (key.startsWith("T3_ACP_MCP_")) delete env[key];
  return env;
}

async function git(cwd: string, args: string[], index?: string) {
  const env = gitEnvironment();
  if (index) env.GIT_INDEX_FILE = index;
  const { stdout } = await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd, env, timeout: 60_000,
  });
  return stdout.trim();
}

type Settings = { repo: string; base?: string; artifacts?: string };

export function artifactRoot() {
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "pi-xstate", "runs");
}

function directory(options: Settings, id: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("Invalid workspace ID.");
  return resolve(options.artifacts ?? artifactRoot(), id);
}

async function exists(path: string) {
  return stat(path).then(() => true, error => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
}

// The caller owns the run lock. A published patch always precedes worktree
// removal, so recovery can repeat capture after a crash at either boundary.
export async function recoverGit(options: Settings, id: string): Promise<GitHandoff | undefined> {
  const dir = directory(options, id);
  if (!await exists(dir)) return;
  const cwd = join(dir, "checkout");
  const patch = join(dir, "handoff.patch");
  try {
    const { repo, base } = JSON.parse(await readFile(join(dir, "lease.json"), "utf8"));
    if (repo !== await realpath(options.repo)) throw new Error("Workspace repository mismatch.");
    if (!await exists(patch)) {
      if (await git(cwd, ["rev-parse", "HEAD"]) !== base ||
          await git(cwd, ["rev-parse", "--show-toplevel"]) !== await realpath(cwd)) {
        throw new Error("Workspace changed since acquisition.");
      }
      const index = join(dir, crypto.randomUUID() + ".index");
      const temp = index + ".patch";
      await git(cwd, ["read-tree", base], index);
      await git(cwd, ["add", "-A", "--", "."], index);
      await git(cwd, ["diff", "--cached", "--binary", "--full-index", "--no-ext-diff",
        "--no-textconv", "--output=" + temp, base, "--"], index);
      await rm(index, { force: true });
      await rename(temp, patch);
    }
    const { size: bytes } = await stat(patch);
    if (await exists(cwd)) await git(repo, ["worktree", "remove", "--force", cwd]);
    if (bytes) return { base, patch, bytes };
    await rm(dir, { recursive: true, force: true });
  } catch (error) {
    throw new Error(`Worktree handoff failed. Inspect ${dir}: ${String(error)}`);
  }
}

export function gitWorkspaces(options: Settings): Workspaces<Checkout, GitHandoff> {
  const repo = resolve(options.repo);
  return {
    modes: ["shared", "worktree"],
    resolve(profile, requested) {
      const mode = requested ?? profile.workspace ?? (profile.writes ? "worktree" : "shared");
      if (mode !== "shared" && mode !== "worktree") throw new Error("Unknown Git workspace.");
      if (profile.writes && mode !== "worktree") throw new Error("Writers require a worktree.");
      return mode;
    },
    async open(mode, id, signal) {
      signal.throwIfAborted();
      if (mode === "shared") return { workspace: { cwd: repo, isolated: false }, finish: async () => undefined };
      const base = await git(repo, ["rev-parse", "--verify", "--end-of-options", (options.base ?? "HEAD") + "^{commit}"]);
      const dir = directory(options, id);
      await mkdir(resolve(dir, ".."), { recursive: true, mode: 0o700 });
      await mkdir(dir, { mode: 0o700 });
      const cwd = join(dir, "checkout");
      try {
        signal.throwIfAborted();
        await git(repo, ["worktree", "add", "--detach", cwd, base]);
        await writeFile(join(dir, "lease.json"), JSON.stringify({ repo: await realpath(repo), base }));
      } catch (error) {
        if (await exists(cwd)) await git(repo, ["worktree", "remove", "--force", cwd]);
        await rm(dir, { recursive: true, force: true });
        throw error;
      }
      return { workspace: { cwd, isolated: true }, finish: () => recoverGit(options, id) };
    },
  };
}
