import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compositionId, digest, harnessId, systemPrompt, type Composition, type Harness } from "../lib/runshape/core/index.ts";

const slot = { input: digest("task"), result: digest("decision") };
const review: Harness = {
  ...slot, gate: digest("accept"), output: digest("report"), instructions: "Review", model: "test", context: "fresh",
  tools: [], delegates: [], skills: ["Base"], limits: { wallMs: 10, tokens: 100, toolCalls: 0 },
};
const base: Composition = {
  graph: { artifact: digest("graph"), entrypoint: "main", lock: digest("lock"), slots: { review: slot, audit: slot } },
  bindings: { review, audit: { ...review, instructions: "Audit" } },
  segmentation: "single", limits: { wallMs: 20, transitions: 2, artifacts: 0 },
};

let cwd: string;
function write(name: string, text: string) {
  const file = join(cwd, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function compose(...args: string[]) {
  const cmd = [process.execPath, join(import.meta.dir, "compose.ts"), ...args];
  const { exitCode, stdout, stderr } = Bun.spawnSync({ cmd, cwd });
  if (exitCode) throw new Error(stderr.toString());
  return JSON.parse(stdout.toString());
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "compose-"));
  write("base.json", JSON.stringify(base));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

test("explicit context changes one role and travels with it to another graph", () => {
  const skill = "---\nallowed-tools: Bash\n---\nSee references/local.md";
  write("AGENTS.md", "Project");
  write("src/AGENTS.md", "Package");
  write(".agents/skills/check/SKILL.md", skill);
  write(".agents/skills/check/references/local.md", "Ambient reference");
  write("src/style/SKILL.md", "Style");
  expect(compose("base.json", "review")).toEqual(base);
  const next: Composition = compose("base.json", "review",
    "--skill", "src/style/SKILL.md", "--agents", "AGENTS.md", "--skill", "check", "--agents", "src/AGENTS.md");
  const h = next.bindings.review;
  expect(h).toEqual({ ...review, agents: ["Project", "Package"], skills: ["Base", "Style", skill] });
  expect(systemPrompt(h)).toBe(["Project", "Package", "Base", "Style", skill, "Review"].join("\n\n"));
  expect(compositionId(next)).not.toBe(compositionId(base));
  expect(harnessId(h)).not.toBe(harnessId(review));
  expect(harnessId(next.bindings.audit)).toBe(harnessId(base.bindings.audit));

  write("next.json", JSON.stringify(next));
  for (const name of [".agents", "AGENTS.md", "src"]) rmSync(join(cwd, name), { recursive: true });
  write("role.json", JSON.stringify(compose("next.json", "review", "--extract")));
  const other = { ...base, graph: { ...base.graph, artifact: digest("other") } };
  write("other.json", JSON.stringify(other));
  expect(compose("other.json", "audit", "--use", "role.json")).toEqual({ ...other, bindings: { review, audit: h } });
});

test("unknown slots, unavailable skills and incompatible harnesses fail before export", () => {
  expect(() => compose("base.json", "toString")).toThrow("Unknown slot");
  expect(() => compose("base.json", "review", "--skill", "missing")).toThrow("SKILL.md");
  expect(() => compose("base.json", "review", "--skill", "../unsafe")).toThrow("Expected a skill");
  for (const key of ["input", "output", "gate", "result", "resources"]) {
    write("bad.json", JSON.stringify({ ...review, [key]: digest("changed") }));
    expect(() => compose("base.json", "review", "--use", "bad.json", "--extract")).toThrow("Incompatible");
  }
});
