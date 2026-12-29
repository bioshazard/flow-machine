import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { discover } from "./discover.ts";

let root: string;
beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), "pi-workspace-")), "repo");
  mkdirSync(root);
});
afterEach(() => rmSync(dirname(root), { recursive: true, force: true }));

function write(path: string, text = "guidance") {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

test("Pi chooses one guidance file per scope, from the linked worktree through cwd", () => {
  write("../AGENTS.md");
  write(".git", "gitdir: ../.git/worktrees/repo\n");
  write("../.git/worktrees/repo/commondir", "../..\n");
  write("AGENTS.md");
  write("src/AGENTS.md");
  write("src/AGENTS.override.md");
  write("src/api/CLAUDE.md");
  write("src/ui/AGENTS.md");
  const alias = join(root, "../alias");
  symlinkSync(root, alias);
  expect(discover(alias, "src/api").agents).toEqual(["AGENTS.md", "src/AGENTS.override.md", "src/api/CLAUDE.md"]);
});

test("only selected worktree skill trees contribute metadata, including manual skills", () => {
  const skill = "---\nname: review\ndescription: Review code\ndisable-model-invocation: true\n---\nBody";
  write("vendor/check/SKILL.md", skill);
  write("vendor/check/examples/SKILL.md", skill);
  mkdirSync(join(root, ".agents/skills"), { recursive: true });
  symlinkSync("../../vendor/check", join(root, ".agents/skills/check"));
  write(".pi/skills/collection/style/SKILL.md", "---\ndescription: Check style\n---\nBody");
  write(".pi/skills/missing/SKILL.md", "No description");
  write(".pi/skills/other.md", skill);
  write("src/.pi/skills/review/SKILL.md", skill);
  write("skills/review/SKILL.md", skill);
  symlinkSync("../../.agents/skills/check", join(root, ".pi/skills/check"));
  symlinkSync("..", join(root, ".pi/skills/collection/loop"));
  expect(discover(root, "src").skills).toEqual([
    { name: "review", path: ".agents/skills/check/SKILL.md", description: "Review code", disableModelInvocation: true },
    { name: "style", path: ".pi/skills/collection/style/SKILL.md", description: "Check style", disableModelInvocation: false },
  ]);
});

test("distinct files with the same Pi name are ambiguous", () => {
  for (const dir of [".agents", ".pi"]) write(`${dir}/skills/check/SKILL.md`, "---\ndescription: Check\n---");
  expect(() => discover(root)).toThrow(/Ambiguous skill "check".*\.agents.*\.pi/);
});

test("neither directory links nor individual files can bring in resources from a sibling", () => {
  write("README.md");
  write("../repo-other/AGENTS.md");
  write("../repo-other/SKILL.md", "---\ndescription: Outside\n---");
  mkdirSync(join(root, ".agents/skills/link"), { recursive: true });
  symlinkSync("../repo-other", join(root, "outside"));
  symlinkSync("outside/AGENTS.md", join(root, "AGENTS.md"));
  symlinkSync("../../outside", join(root, ".agents/skills/dir"));
  symlinkSync("../../../outside/SKILL.md", join(root, ".agents/skills/link/SKILL.md"));
  expect(discover(root)).toEqual({ agents: [], skills: [] });
  for (const cwd of ["../repo-other", "outside", "README.md"]) {
    expect(() => discover(root, cwd)).toThrow("inside the workspace");
  }
});
