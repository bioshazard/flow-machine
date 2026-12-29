import { canonical, digest } from "./digest.ts";
import { harnessId } from "./registry.ts";
import type { CapabilityPolicy, Harness, ToolDefinition } from "./types.ts";
import { fields, limit, names, validateTool, validateTools } from "./validation.ts";

export function toolId(tool: ToolDefinition): string {
  const id = digest({ schema: "runshape.tool/v1", tool });
  validateTool(tool);
  return id;
}

// A release can revise the model-facing description. Its call signature
// must still match the implementation the host grants for that name.
export function assertToolGrants(requested: readonly ToolDefinition[], granted: readonly ToolDefinition[]): void {
  canonical([requested, granted]);
  validateTools(requested);
  validateTools(granted);
  const host = new Map(granted.map(tool => [tool.name, tool]));
  for (const { name, parameters } of requested) {
    const tool = host.get(name);
    if (!tool) throw new Error(`Tool not granted by host: ${name}.`);
    if (canonical(tool.parameters) !== canonical(parameters)) {
      throw new Error(`Tool parameters mismatch: ${name}.`);
    }
  }
}

function validatePolicy(policy: CapabilityPolicy) {
  canonical(policy);
  fields(policy, ["tools", "delegates", "toolCalls"]);
  names(policy.tools);
  names(policy.delegates);
  limit(policy.toolCalls, 0);
}

// Policies describe sets of permissions. Presentation order belongs to the harness.
export function policyId(policy: CapabilityPolicy): string {
  validatePolicy(policy);
  return digest({
    schema: "runshape.capability-policy/v1",
    policy: { tools: [...policy.tools].sort(), delegates: [...policy.delegates].sort(), toolCalls: policy.toolCalls },
  });
}

export function policyOf(harness: Harness): CapabilityPolicy {
  harnessId(harness);
  return {
    tools: harness.tools.map(tool => tool.name),
    delegates: [...harness.delegates],
    toolCalls: harness.limits.toolCalls,
  };
}

export function assertPolicy(policy: CapabilityPolicy, allowed: CapabilityPolicy): void {
  validatePolicy(policy);
  validatePolicy(allowed);
  if (policy.tools.some(name => !allowed.tools.includes(name))) throw new Error("Policy requests an ungranted tool.");
  if (policy.delegates.some(name => !allowed.delegates.includes(name))) throw new Error("Policy requests an ungranted delegate.");
  if (policy.toolCalls > allowed.toolCalls) throw new Error("Policy increases the tool call limit.");
}

export function applyPolicy(base: Harness, policy: CapabilityPolicy): Harness {
  assertPolicy(policy, policyOf(base));
  const narrowed = {
    ...base,
    tools: base.tools.filter(tool => policy.tools.includes(tool.name)),
    delegates: base.delegates.filter(name => policy.delegates.includes(name)),
    limits: { ...base.limits, toolCalls: policy.toolCalls },
  };
  harnessId(narrowed);
  return narrowed;
}
