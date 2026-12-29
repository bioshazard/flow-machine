import { assertPolicy, assertToolGrants, policyOf } from "./capabilities.ts";
import { assertContextPolicy, contextPolicyOf } from "./context.ts";
import type { Harness } from "./types.ts";
import { modelPolicy } from "./validation.ts";

// Compare against the target's existing binding at authoring time. The host
// still checks the completed release against its executable and required tools.
export function assertHarnessCompatible(candidate: Harness, allowed: Harness): void {
  assertContextPolicy(contextPolicyOf(candidate), contextPolicyOf(allowed));
  assertPolicy(policyOf(candidate), policyOf(allowed));
  assertToolGrants(candidate.tools, allowed.tools);
  if (candidate.limits.tokenAccounting && !allowed.limits.tokenAccounting) {
    throw new Error("Host counts cache reads toward the token limit.");
  }
  for (const key of ["input", "output", "gate", "result", "resources"] as const) {
    if (candidate[key] !== allowed[key]) throw new Error(`Incompatible harness ${key}.`);
  }
  if (modelPolicy(candidate.model) !== modelPolicy(allowed.model)) throw new Error("Incompatible model policy.");
}
