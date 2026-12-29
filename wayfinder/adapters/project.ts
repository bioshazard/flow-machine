import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { gitEnvironment } from "../../lib/subagents/adapters/git.ts";

// Local Git settings follow linked worktrees. Never take executable commands
// from a tracked file, an included configuration file or an agent response.
export function projectCommand(repo: string, command: "prepare" | "quickCheck"): string[] | undefined {
  if (!existsSync(join(repo, ".git"))) return;
  const key = "flowmachine." + command;
  let raw: string;
  try {
    raw = execFileSync("git", ["config", "--local", "--no-includes", "--null", "--get-all", key],
      { cwd: repo, encoding: "utf8", timeout: 10_000, env: gitEnvironment(), stdio: "pipe" });
  } catch (error) {
    if (error instanceof Error && "status" in error && error.status === 1) return;
    throw new Error(`Could not read the local ${key} setting.`);
  }
  const invalid = `Set ${key} once, as a JSON array containing an executable and its arguments.`;
  let argv: unknown;
  try { argv = JSON.parse(raw.slice(0, -1)); }
  catch { throw new Error(invalid); }
  if (!Array.isArray(argv) || !argv.every(v => typeof v === "string" && !v.includes("\0")) || !argv[0]?.trim()) {
    throw new Error(invalid);
  }
  return argv;
}
