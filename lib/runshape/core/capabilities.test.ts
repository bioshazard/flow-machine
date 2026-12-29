import { expect, test } from "bun:test";
import {
  applyPolicy, assertHarnessCompatible, assertPolicy, assertToolGrants, digest, harnessId, policyId, policyOf, toolId,
  type Harness, type ToolDefinition,
} from "./index.ts";

const parameters = { type: "object", properties: { path: { type: "string" } }, required: ["path"] };
const read = { name: "read", description: "Read a file.", parameters };
const write = { ...read, name: "write", description: "Write a file." };
const base: Harness = {
  input: digest("task"), result: digest("patch"), output: digest("proposal"), gate: digest("check"), instructions: "Implement",
  model: "test", context: "fresh", skills: [], tools: [write, read], delegates: ["review", "plan"],
  limits: { wallMs: 500, tokens: 100, toolCalls: 3 },
};

test("excluding cache reads changes the harness identity and requires host permission", () => {
  const next = structuredClone(base);
  next.limits.tokenAccounting = "exclude-cache-reads";
  expect(harnessId(next)).not.toBe(harnessId(base));
  assertHarnessCompatible(base, next);
  expect(() => assertHarnessCompatible(next, base)).toThrow("cache reads");
  Object.assign(next.limits, { tokenAccounting: "unknown" });
  expect(() => harnessId(next)).toThrow("token accounting");
});

test("the tool version covers its description and complete object schema", () => {
  const id = toolId(read);
  expect(id).toBe(digest({ schema: "runshape.tool/v1", tool: read }));
  const reordered = { required: ["path"], properties: parameters.properties, type: "object" };
  expect(toolId({ ...read, parameters: reordered })).toBe(id);
  for (const change of [
    { name: "open" }, { description: "Inspect a file." },
    { parameters: { ...parameters, additionalProperties: false } },
  ]) {
    const tool = { ...read, ...change };
    expect(toolId(tool)).not.toBe(id);
    expect(harnessId({ ...base, tools: [write, tool] })).not.toBe(harnessId(base));
  }
});

test("only plain, data-only tool definitions can identify or grant tools", () => {
  let invoked = false;
  for (const tool of [
    "read", null, { ...read, name: " " }, { ...read, description: "" },
    { ...read, execute: "handler" }, { ...read, execute() {} },
    { ...read, get name() { invoked = true; return "read"; } },
    ...[null, [], {}, { type: "string" }, { ...parameters, extra: undefined },
      { ...parameters, properties: { path: () => "string" } }].map(parameters => ({ ...read, parameters })),
  ] as ToolDefinition[]) {
    expect(() => toolId(tool)).toThrow();
    expect(() => harnessId({ ...base, tools: [tool] })).toThrow();
    expect(() => assertToolGrants([], [tool])).toThrow();
  }
  expect(invoked).toBe(false);
});

test("a host grants exact names and call signatures, allowing revised descriptions", () => {
  const revised = { ...read, description: "Check the current source." };
  assertToolGrants([revised], [write, read]);
  expect(() => assertToolGrants([read, revised], [read])).toThrow("unique");
  expect(() => assertToolGrants([], [read, revised])).toThrow("unique");
  expect(() => assertToolGrants([read], [write])).toThrow("not granted");
  const changed = { ...read, parameters: { ...parameters, required: [] } };
  expect(() => assertToolGrants([changed], [read])).toThrow("parameters");
});

test("a policy versions permission sets independently of tool descriptions and order", () => {
  const full = policyOf(base);
  expect(full).toEqual({ tools: ["write", "read"], delegates: ["review", "plan"], toolCalls: 3 });
  const reversed = { ...full, tools: ["read", "write"], delegates: ["plan", "review"] };
  expect(policyId(reversed)).toBe(policyId(full));
  expect(applyPolicy(base, reversed)).toEqual(base);
  const revised = { ...base, tools: [write, { ...read, description: "Inspect a file." }] };
  expect(policyId(policyOf(revised))).toBe(policyId(full));
  for (const change of [{ tools: ["read"] }, { delegates: [] }, { toolCalls: 0 }]) {
    const policy = { ...full, ...change };
    expect(policyId(policy)).not.toBe(policyId(full));
    expect(() => assertPolicy(full, policy)).toThrow();
    const h = applyPolicy(base, policy);
    expect(policyOf(h)).toEqual(policy);
    expect(harnessId(h)).not.toBe(harnessId(base));
    expect(() => applyPolicy(h, full)).toThrow();
  }
  expect(policyOf(base)).toEqual(full);
});

test("policies reject hidden fields, duplicate names and invalid budgets before narrowing", () => {
  const full = policyOf(base);
  for (const change of [
    { skills: [] }, { [Symbol()]: "hidden" }, { tools: ["read", "read"] }, { delegates: [" "] },
    { tools: [read] }, { tools: new Array(1) }, { delegates: null }, { toolCalls: undefined },
    { toolCalls: -1 }, { toolCalls: 1.5 }, { toolCalls: Infinity }, { toolCalls: 2 ** 53 },
  ]) {
    const policy = Object.assign({}, full, change);
    expect(() => policyId(policy)).toThrow();
    expect(() => assertPolicy(full, policy)).toThrow();
    expect(() => applyPolicy(base, policy)).toThrow();
  }
});
