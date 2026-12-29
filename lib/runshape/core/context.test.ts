import { expect, test } from "bun:test";
import {
  applyContextPolicy, assertContextPolicy, contextPolicyId, contextPolicyOf, digest, harnessId,
  type ContextPolicy, type Harness,
} from "./index.ts";

const legacy: Harness = {
  input: digest("task"), result: digest("patch"), output: digest("proposal"), gate: digest("check"), instructions: "Implement",
  model: "test", context: "fork", skills: [], tools: [], delegates: [],
  limits: { wallMs: 500, tokens: 100, toolCalls: 0 },
};
const base: Harness = { ...legacy, projection: ["revision", "map", "draft"] };

test("no projection preserves the existing harness identity", () => {
  const none = contextPolicyOf(legacy);
  expect(none).toEqual({ inheritance: "fork", projection: [] });
  const narrowed = applyContextPolicy(base, none);
  expect(narrowed).toEqual(legacy);
  expect(harnessId(narrowed)).toBe("sha256:03868de1b23adcf0b64c59b421a14713ad8f335b228a54be3462ff9d4c04b673");
  expect(() => harnessId({ ...legacy, projection: [] })).toThrow("Omit");
  expect(() => applyContextPolicy(narrowed, contextPolicyOf(base))).toThrow("ungranted");
});

test("policy identity ignores section order while the harness keeps its own order", () => {
  const full = contextPolicyOf(base);
  const reversed = { ...full, projection: ["draft", "map", "revision"] };
  expect(full.projection).not.toBe(base.projection);
  expect(contextPolicyId(reversed)).toBe(contextPolicyId(full));
  expect(applyContextPolicy(base, reversed)).toEqual(base);
  const policy = { ...full, projection: ["draft", "revision"] };
  const changed = applyContextPolicy(base, policy);
  expect(contextPolicyId(policy)).not.toBe(contextPolicyId(full));
  expect(harnessId(changed)).not.toBe(harnessId(base));
  expect(changed.projection).toEqual(["revision", "draft"]);
  expect(policy.projection).toEqual(["draft", "revision"]);
  expect(base.projection).toEqual(["revision", "map", "draft"]);
  expect(() => applyContextPolicy(base, { ...full, projection: ["map.title"] })).toThrow("ungranted");
});

test("only a fork can drop inherited history, and session ownership is fixed", () => {
  const modes = ["fresh", "fork", "session"] as const;
  for (const context of modes) {
    const h = { ...base, context };
    const full = contextPolicyOf(h);
    for (const inheritance of modes) {
      const policy = { ...full, inheritance };
      if (inheritance === context) expect(applyContextPolicy(h, policy)).toEqual(h);
      else if (context === "fork" && inheritance === "fresh") {
        expect(applyContextPolicy(h, policy)).toEqual({ ...h, context: "fresh" });
        expect(contextPolicyId(policy)).not.toBe(contextPolicyId(full));
      } else expect(() => applyContextPolicy(h, policy)).toThrow("inheritance");
    }
  }
});

test("context settings must contain only data and unique section names", () => {
  const full = contextPolicyOf(base);
  let invoked = false;
  const invalid = [null, {}, [" "], ["map", "map"], [123], new Array(1)];
  for (const projection of invalid) {
    expect(() => harnessId({ ...base, projection } as Harness)).toThrow();
  }
  for (const policy of [
    ...invalid.map(projection => ({ ...full, projection })),
    { inheritance: "fresh" }, { ...full, inheritance: "all" }, { ...full, [Symbol()]: "hidden" },
    { ...full, history: [] }, { ...full, get projection() { invoked = true; return []; } },
  ] as ContextPolicy[]) {
    expect(() => contextPolicyId(policy)).toThrow();
    expect(() => assertContextPolicy(full, policy)).toThrow();
    expect(() => applyContextPolicy(base, policy)).toThrow();
  }
  expect(invoked).toBe(false);
});
