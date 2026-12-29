import { expect, test } from "bun:test";
import {
  applyPolicy, assertHarnessCompatible, digest, harnessId, loadSkillTool, modelSize, policyId, policyOf, readSkill, systemPrompt, toolId,
  type CatalogSkill, type Harness,
} from "../core/index.ts";
import { capturePrompt, componentId, promptId, resolvePrompt, type Component, type PromptRecipe } from "./index.ts";

const base: Harness = {
  input: digest("patch"), result: digest("decision"), gate: digest("review"), output: digest("report"), context: "fork",
  model: "a", tools: ["read", "search"].map(name => ({ name, description: name, parameters: { type: "object" } })),
  delegates: ["audit"], limits: { wallMs: 50, tokens: 100, toolCalls: 2 },
  agents: ["Project", "Package"], skills: ["Review", "Style"], instructions: "Check 💡\r\n",
};

function capture(h = base) {
  const parts = new Map<string, Component>();
  const recipe = capturePrompt(h, (id, text) => parts.set(id, text));
  return { recipe, read: (id: string) => parts.get(id)! };
}

test("component IDs preserve exact text that can round-trip through UTF-8", () => {
  const text = base.instructions;
  expect(componentId(text)).toBe(digest({ schema: "runshape.prompt-component/v1", text }));
  expect(componentId(text)).not.toBe(componentId(text.trim()));
  for (const invalid of ["", " \n", "\uD800"]) expect(() => componentId(invalid)).toThrow();
});

test("prompt identity includes every ordered prompt field and excludes host configuration", () => {
  const { recipe, read } = capture();
  expect(recipe).toEqual({
    model: "a", tools: base.tools.map(t => ({ name: t.name, id: toolId(t) })), output: digest("report"), agents: base.agents!.map(componentId),
    skills: base.skills.map(componentId), instructions: componentId(base.instructions),
  });
  const id = promptId(recipe);
  expect(id).toBe(digest({ schema: "runshape.prompt/v1", recipe }));
  expect(promptId(capture({ ...base, gate: digest("other"), context: "fresh" }).recipe)).toBe(id);
  for (const change of [
    { model: "b" }, { tools: recipe.tools.toReversed() }, { output: digest("other") }, { agents: recipe.agents!.toReversed() },
    { skills: recipe.skills.toReversed() }, { instructions: componentId("Check") },
  ]) expect(promptId({ ...recipe, ...change })).not.toBe(id);
  expect(harnessId(resolvePrompt(base, recipe, read))).toBe(harnessId(base));
});

test("resolution keeps host fields, allows fewer tools and preserves absent versus empty agents", () => {
  const { agents, ...rest } = base;
  const next = { ...rest, model: "b", tools: base.tools.slice(0, 1), instructions: "Look for regressions" };
  for (const h of [next, { ...next, agents: [] }]) {
    const { recipe, read } = capture({ ...h, input: digest("another"), gate: digest("other"), delegates: [] });
    expect(resolvePrompt(Object.freeze(base), Object.freeze(recipe), read)).toStrictEqual(h);
  }
  expect(promptId(capture(next).recipe)).not.toBe(promptId(capture({ ...next, agents: [] }).recipe));
});

test("malformed recipes and incompatible requests fail before reading any components", () => {
  const { recipe } = capture();
  let reads = 0;
  const read = () => { reads++; return ""; };
  for (const change of [
    { gate: "override" }, { model: "" }, { model: { selection: "user", extra: true } },
    { output: " " }, { tools: [recipe.tools[0], recipe.tools[0]] }, { skills: [recipe.instructions, recipe.instructions] },
    { agents: ["path"] }, { skills: ["sha256:0"] }, { instructions: recipe.instructions.toUpperCase() },
  ]) {
    const invalid = { ...recipe, ...change } as PromptRecipe;
    expect(() => promptId(invalid)).toThrow();
    expect(() => resolvePrompt(base, invalid, read)).toThrow();
  }
  const user = { selection: "user" } as const;
  expect(() => resolvePrompt({ ...base, tools: [] }, recipe, read)).toThrow("not granted");
  expect(() => resolvePrompt(base, { ...recipe, output: digest("other") }, read)).toThrow("output");
  expect(() => resolvePrompt(base, { ...recipe, model: user }, read)).toThrow("model");
  expect(() => resolvePrompt({ ...base, model: user }, recipe, read)).toThrow("model");
  expect(reads).toBe(0);
});

test("a description can change the prompt without changing authority", () => {
  const revised = { ...base, tools: base.tools.map(t => ({ ...t, description: "Carefully " + t.name })) };
  const { recipe, read } = capture(revised);
  expect(promptId(recipe)).not.toBe(promptId(capture().recipe));
  const resolved = resolvePrompt(base, recipe, read);
  expect(resolved).toEqual(revised);
  expect(policyId(policyOf(resolved))).toBe(policyId(policyOf(base)));
  expect(() => resolvePrompt(base, recipe, capture().read)).toThrow();
  const drift = capture({ ...base, tools: [{ ...base.tools[0], parameters: { type: "object", required: ["path"] } }] });
  expect(() => resolvePrompt(base, drift.recipe, drift.read)).toThrow("parameters");
});

test("resolution verifies each layer even when the user selects the model", () => {
  const h: Harness = { ...base, model: { selection: "user" } };
  const { recipe, read } = capture(h);
  expect(resolvePrompt(h, recipe, read)).toEqual(h);
  for (const id of [...recipe.agents!, ...recipe.skills, recipe.instructions]) {
    expect(() => resolvePrompt(h, recipe, key => key === id ? "changed" : read(key))).toThrow("integrity");
  }
});

test("size aliases are canonical and never replace a user selection policy", () => {
  const large = { ...base, model: modelSize("oracle") };
  const small = { ...base, model: modelSize("small") };
  const user: Harness = { ...base, model: { selection: "user" } };
  expect(harnessId(large)).toBe(harnessId({ ...base, model: modelSize("large") }));
  const { recipe, read } = capture(large);
  expect(promptId(recipe)).not.toBe(promptId(capture(small).recipe));
  expect(resolvePrompt(small, recipe, read)).toEqual(large);
  expect(() => resolvePrompt(user, recipe, read)).toThrow("model policy");
  expect(() => assertHarnessCompatible(user, large)).toThrow("model policy");
  for (const size of ["oracle", "unknown", undefined]) {
    const model = { selection: "size", size } as Harness["model"];
    expect(() => promptId({ ...recipe, model })).toThrow();
    expect(() => harnessId({ ...base, model })).toThrow();
  }
});

const available: CatalogSkill = { name: "check-ids", description: "Check IDs", mode: "available", body: "Keep 007." };
const manual: CatalogSkill = { name: "interview", description: "Ask questions", mode: "manual", body: "Ask one at a time." };
const reviewer: Harness = { ...base, skillCatalog: [available, manual], tools: [loadSkillTool] };

test("a model sees only available metadata until a tool lookup or a manual invocation", () => {
  const ordinary = systemPrompt(reviewer);
  expect(ordinary).toStartWith("Project\n\nPackage\n\nReview\n\nStyle\n\n");
  for (const value of [available.name, available.description, loadSkillTool.name]) expect(ordinary).toContain(value);
  for (const value of [available.body, manual.name, manual.description, manual.body]) expect(ordinary).not.toContain(value);
  expect(readSkill(reviewer, "available", available.name)).toBe(available.body);
  expect(() => readSkill(reviewer, "available", manual.name)).toThrow("Unknown available skill");
  for (const name of [available.name, "missing", ""]) expect(() => systemPrompt(reviewer, name)).toThrow("Unknown manual skill");
  expect(systemPrompt(reviewer, manual.name)).toEndWith(manual.body + "\n\n" + reviewer.instructions);
  expect(systemPrompt(reviewer)).toBe(ordinary);
  expect(systemPrompt({ ...base, skillCatalog: [manual] })).toBe(systemPrompt(base));
});

test("catalog metadata and exact bodies round-trip independently of the source workspace", () => {
  const { recipe, read } = capture(reviewer);
  const refs = reviewer.skillCatalog!.map(skill => ({ ...skill, body: componentId(skill.body) }));
  expect(recipe.skillCatalog).toEqual(refs);
  expect(resolvePrompt(reviewer, recipe, read)).toStrictEqual(reviewer);
  for (const ref of refs) {
    expect(() => resolvePrompt(reviewer, recipe, id => id === ref.body ? "changed" : read(id))).toThrow("integrity");
  }
  for (const change of [{ body: "Keep 007.\n" }, { mode: "manual" as const }, { name: "ids" }, { description: "New" }]) {
    const variant = { ...reviewer, skillCatalog: [{ ...available, ...change }, manual] };
    expect(harnessId(variant)).not.toBe(harnessId(reviewer));
    expect(promptId(capture(variant).recipe)).not.toBe(promptId(recipe));
  }
  const original = capture(base);
  expect(resolvePrompt({ ...base, skillCatalog: [manual] }, original.recipe, original.read)).toStrictEqual(base);
});

test("catalog entries require unique names, unambiguous activation and pinned content", () => {
  const { recipe } = capture(reviewer);
  const ref = recipe.skillCatalog![0];
  for (const skillCatalog of [
    [], [available, { ...manual, name: available.name }], [available, { ...manual, body: available.body }],
    [{ ...manual, body: base.skills[0] }], [{ ...manual, description: "" }], [{ ...manual, mode: "auto" }],
    [{ ...manual, extra: true }], [{ ...manual, body: " " }],
    ...["../path", "UPPER", "-a", "a-", "a--b", "a".repeat(65)].map(name => [{ ...manual, name }]),
  ]) expect(() => harnessId({ ...reviewer, skillCatalog } as Harness)).toThrow();
  for (const skillCatalog of [[], [ref, ref], [available], [{ ...ref, body: recipe.skills[0] }]]) {
    expect(() => promptId({ ...recipe, skillCatalog })).toThrow();
  }
});

test("available skills need a granted reader with a usable call budget even after policy narrowing", () => {
  const { recipe } = capture(reviewer);
  expect(() => promptId({ ...recipe, tools: [] })).toThrow("load_skill");
  expect(() => harnessId({ ...reviewer, tools: [] })).toThrow("load_skill");
  expect(() => harnessId({ ...reviewer, tools: [{ ...loadSkillTool, parameters: { type: "object" } }] })).toThrow("load_skill");
  const policy = policyOf(reviewer);
  for (const change of [{ tools: [] }, { toolCalls: 0 }]) {
    expect(() => applyPolicy(reviewer, { ...policy, ...change })).toThrow("load_skill");
  }
  const host = { ...base, tools: [loadSkillTool] };
  expect(resolvePrompt(host, recipe, capture(reviewer).read)).toStrictEqual(reviewer);
  expect(() => resolvePrompt(base, recipe, capture(reviewer).read)).toThrow("not granted");
});
