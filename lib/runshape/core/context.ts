import { canonical, digest } from "./digest.ts";
import { harnessId } from "./registry.ts";
import type { ContextPolicy, Harness } from "./types.ts";
import { fields, names, validateInheritance } from "./validation.ts";

function validatePolicy(policy: ContextPolicy) {
  canonical(policy);
  fields(policy, ["inheritance", "projection"]);
  validateInheritance(policy.inheritance);
  names(policy.projection);
}

export function contextPolicyOf(harness: Harness): ContextPolicy {
  harnessId(harness);
  return { inheritance: harness.context, projection: [...(harness.projection ?? [])] };
}

export function contextPolicyId(policy: ContextPolicy): string {
  validatePolicy(policy);
  return digest({
    schema: "runshape.context-policy/v1",
    policy: { inheritance: policy.inheritance, projection: [...policy.projection].sort() },
  });
}

export function assertContextPolicy(policy: ContextPolicy, allowed: ContextPolicy): void {
  validatePolicy(policy);
  validatePolicy(allowed);
  if (policy.inheritance !== allowed.inheritance && !(allowed.inheritance === "fork" && policy.inheritance === "fresh")) {
    throw new Error("Incompatible context inheritance.");
  }
  if (policy.projection.some(name => !allowed.projection.includes(name))) {
    throw new Error("Policy requests an ungranted context section.");
  }
}

// The host defines each section and its presentation order. Only names are pinned.
export function applyContextPolicy(base: Harness, policy: ContextPolicy): Harness {
  assertContextPolicy(policy, contextPolicyOf(base));
  const { projection = [], ...rest } = base;
  const selected = projection.filter(name => policy.projection.includes(name));
  return { ...rest, context: policy.inheritance, ...(selected.length && { projection: selected }) };
}
