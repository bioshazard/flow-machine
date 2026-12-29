import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compositionId, contextPolicyId, contextPolicyOf, digest, harnessId, policyId, policyOf, toolId,
  type Composition, type Harness,
} from "../lib/runshape/core/index.ts";
import { componentId, promptId } from "../lib/runshape/prompts/index.ts";

const slot = { input: digest("task"), result: digest("decision") };
const review: Harness = {
  ...slot, gate: digest("accept"), output: digest("report"), instructions: "Review", model: "test", context: "fresh",
  tools: [{ name: "read", description: "Read", parameters: { type: "object" } }],
  delegates: [], skills: ["Base"], limits: { wallMs: 10, tokens: 100, toolCalls: 4 },
};
const base: Composition = {
  graph: { artifact: digest("graph"), entrypoint: "main", lock: digest("lock"), slots: { review: slot } },
  bindings: { review }, segmentation: "single", limits: { wallMs: 20, transitions: 2, artifacts: 0 },
};

let cwd: string;
const recipe = "library/review.json";
const instructionsFile = `library/components/${componentId(review.instructions).slice("sha256:".length)}.md`;
const read = (name: string) => readFileSync(join(cwd, name), "utf8");
const write = (name: string, text: string) => writeFileSync(join(cwd, name), text);

function run(script: string, ...args: string[]) {
  const cmd = [process.execPath, join(import.meta.dir, script), ...args];
  const { exitCode, stdout, stderr } = Bun.spawnSync({ cmd, cwd });
  if (exitCode) {
    expect(stdout.toString()).toBe("");
    throw new Error(stderr.toString());
  }
  return stdout.toString().trim();
}
const capture = () => run("prompts.ts", "capture", "base.json", "review", recipe);
const compose = (...args: string[]) => JSON.parse(run("compose.ts", "base.json", "review", "--recipe", recipe, ...args));

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "prompts-"));
  write("base.json", JSON.stringify(base));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

test("capturing and resolving the same prompt preserves both identities and embeds no paths", () => {
  const id = capture();
  const saved = JSON.parse(read(recipe));
  expect(id).toBe(promptId(saved));
  expect(saved.instructions).toBe(componentId("Review"));
  const result: Composition = compose();
  expect(result).toEqual(base);
  expect(compositionId(result)).toBe(compositionId(base));
  expect(harnessId(result.bindings.review)).toBe(harnessId(review));
});

test("a tool revision and a narrower policy can be adopted independently", () => {
  const original = capture();
  const policy = "library/review-policy.json";
  const saved = run("prompts.ts", "policy", "base.json", "review", policy);
  expect(saved).toBe(policyId(policyOf(review)));
  const edited = { ...review.tools[0], description: "Read the requested file only." };
  write("read.json", JSON.stringify(edited));
  const id = run("prompts.ts", "tool", "library", "read.json");
  expect(id).toBe(toolId(edited));
  const next = { ...JSON.parse(read(recipe)), tools: [{ name: "read", id }] };
  write(recipe, JSON.stringify(next));
  const changed = compose("--extract");
  expect(changed.tools).toEqual([edited]);
  expect(policyId(policyOf(changed))).toBe(saved);
  expect(promptId(next)).not.toBe(original);

  write(policy, JSON.stringify({ ...policyOf(review), toolCalls: 1 }));
  const release = compose("--policy", policy);
  const limited = release.bindings.review;
  expect(limited).toEqual({ ...changed, limits: { ...review.limits, toolCalls: 1 } });
  expect(policyId(policyOf(limited))).not.toBe(saved);
  write("limited.json", JSON.stringify(release));
  expect(run("prompts.ts", "capture", "limited.json", "review", "again/review.json")).toBe(promptId(next));
  write(policy, JSON.stringify({ ...policyOf(review), tools: [], toolCalls: 0 }));
  expect(compose("--policy", policy, "--extract").tools).toEqual([]);

  write("library/components/" + id.slice(7) + ".json", JSON.stringify(review.tools[0]));
  expect(() => compose()).toThrow("integrity");
});

test("a policy or imported role cannot add permissions to its target", () => {
  capture();
  for (const patch of [{ tools: ["write"] }, { delegates: ["admin"] }, { toolCalls: 5 }]) {
    write("bad.json", JSON.stringify({ ...policyOf(review), ...patch }));
    expect(() => compose("--policy", "bad.json")).toThrow("Policy");
  }
  write("bad.json", JSON.stringify({ ...review, delegates: ["other"] }));
  expect(() => compose("--use", "bad.json")).toThrow("ungranted");
});

test("the context policy round-trips independently of the prompt and tool grants", () => {
  const role: Harness = { ...review, context: "fork", projection: ["brief"] };
  const source = { ...base, bindings: { review: role } };
  write("base.json", JSON.stringify(source));
  const prompt = capture();
  const id = run("prompts.ts", "context", "base.json", "review", "context.json");
  expect(id).toBe(contextPolicyId(contextPolicyOf(role)));
  expect(JSON.parse(read("context.json"))).toEqual({ inheritance: "fork", projection: ["brief"] });
  expect(compose("--context", "context.json")).toEqual(source);

  write("fresh.json", JSON.stringify({ inheritance: "fresh", projection: [] }));
  const narrowed = compose("--context", "fresh.json");
  expect(narrowed).toEqual(base);
  write("fresh-role.json", JSON.stringify(narrowed.bindings.review));
  expect(() => compose("--use", "fresh-role.json", "--context", "context.json")).toThrow("inheritance");
  expect(compositionId(narrowed)).not.toBe(compositionId(source));
  expect(harnessId(narrowed.bindings.review)).not.toBe(harnessId(role));
  write("narrowed.json", JSON.stringify(narrowed));
  expect(run("prompts.ts", "capture", "narrowed.json", "review", "fresh-recipe.json")).toBe(prompt);
  expect(run("prompts.ts", "context", "narrowed.json", "review", "export.json")).not.toBe(id);
});

test("neither a context file nor an imported harness can add history or project data", () => {
  capture();
  for (const role of [{ ...review, context: "fork" as const }, { ...review, projection: ["brief"] }]) {
    write("role.json", JSON.stringify(role));
    write("context.json", JSON.stringify(contextPolicyOf(role)));
    expect(() => compose("--use", "role.json")).toThrow();
    expect(() => compose("--context", "context.json")).toThrow();
  }
});

test("apply the recipe after --use and before local guidance and skills", () => {
  capture();
  const text = "\uFEFFCheck café exports.\r\n";
  write("new.md", text);
  const id = run("prompts.ts", "put", "library", "new.md");
  expect(id).toBe(componentId(text));
  expect(run("prompts.ts", "put", "library", "new.md")).toBe(id);
  write(recipe, JSON.stringify({ ...JSON.parse(read(recipe)), instructions: id }));
  const limits = { ...review.limits, toolCalls: 1 };
  write("role.json", JSON.stringify({ ...review, limits, skills: [], model: "other" }));
  write("AGENTS.md", "Project");
  write("SKILL.md", "Local");
  expect(compose("--skill", "SKILL.md", "--agents", "AGENTS.md", "--use", "role.json", "--extract"))
    .toEqual({ ...review, limits, instructions: text, agents: ["Project"], skills: ["Base", "Local"] });
});

test("capture never overwrites a named recipe or a conflicting component", () => {
  capture();
  write(recipe, "existing");
  expect(capture).toThrow("EEXIST");
  expect(read(recipe)).toBe("existing");
  rmSync(join(cwd, recipe));
  write(instructionsFile, "changed");
  expect(capture).toThrow("Conflicting component");
  expect(read(instructionsFile)).toBe("changed");
  expect(() => read(recipe)).toThrow("ENOENT");
});

test("invalid component references, missing text and digest mismatches fail before export", () => {
  capture();
  const saved = JSON.parse(read(recipe));
  write(instructionsFile, "changed");
  expect(() => compose()).toThrow("integrity check failed");
  rmSync(join(cwd, instructionsFile));
  expect(() => compose()).toThrow("ENOENT");
  write(recipe, JSON.stringify({ ...saved, instructions: "../bad" }));
  expect(() => compose()).toThrow("Invalid prompt component ID");
});

test("direct imports and stored components both reject lossy decoding", () => {
  capture();
  writeFileSync(join(cwd, "SKILL.md"), new Uint8Array([255]));
  expect(() => run("prompts.ts", "put", "library", "SKILL.md")).toThrow();
  expect(() => compose("--agents", "SKILL.md")).toThrow();
  expect(() => compose("--skill", "SKILL.md")).toThrow();
});
