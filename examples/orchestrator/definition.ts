import { resolve } from "node:path";
import {
  assertContextPolicy, assertToolGrants, contextPolicyOf, digest, loadSkillTool, type Composition,
} from "../../lib/runshape/core/index.ts";
import { repositoryToolDefinitions } from "../../lib/subagents/adapters/files.ts";
import { itemSchema } from "../reviewer/contract.ts";
import { assertReviewer, reviewSlot, reviewerHarness } from "../reviewer/index.ts";
import { contract, executable } from "../shared/source.ts";
import { workerPrompt } from "./roles.ts";
import type { Role } from "./supervisor.ts";
import { proposal } from "./worker.ts";

const code = executable(resolve(import.meta.dir, "factory.ts"), [
  resolve(import.meta.dir, "roles.ts"), resolve(import.meta.dir, "../reviewer/prompt.ts"),
]);
// The model sees check names. The worker contract also pins the host's exact commands.
export const workerToolOptions = Object.freeze({
  write: true,
  checks: Object.freeze({ whitespace: Object.freeze(["git", "diff", "--check"] as const) }),
});
export const implement = Object.freeze({
  ...contract(itemSchema, proposal, resolve(import.meta.dir, "worker.ts")),
  resources: digest(workerToolOptions),
});
const graph = {
  ...code, entrypoint: "supervisor",
  slots: { implement: { input: implement.input, result: implement.result }, review: reviewSlot },
};
const tools = repositoryToolDefinitions(workerToolOptions);
const maxToolCalls = 40;
const segmentation = "one-delivery/v1";

export function factoryGraph() {
  return { graph: structuredClone(graph), segmentation };
}

export function factoryDefinition(models: Partial<Record<Role, string>> = {}, options: { skillReader?: boolean } = {}): Composition {
  const model = process.env.PI_MODEL || "gpt-6.2-sol";
  return {
    ...factoryGraph(), limits: { wallMs: 300_000, transitions: 64, artifacts: 1 },
    bindings: {
      implement: {
        ...implement, model: models.worker || process.env.PI_WORKER_MODEL || model, instructions: workerPrompt,
        skills: [], tools: structuredClone(options.skillReader ? [...tools, loadSkillTool] : tools),
        context: "fresh", delegates: [],
        limits: { wallMs: 180_000, tokens: 200_000, toolCalls: maxToolCalls },
      },
      review: reviewerHarness(models.reviewer),
    },
  };
}

export function assertCompatible(value: Composition) {
  if (digest(value.graph) !== digest(graph) || value.segmentation !== segmentation) {
    throw new Error("Pinned graph or dependencies differ. Use the original factory checkout and Bun version.");
  }
  assertReviewer(value.bindings.review);
  const h = value.bindings.implement;
  assertContextPolicy(contextPolicyOf(h), { inheritance: "fresh", projection: [] });
  if (h.resources !== implement.resources) throw new Error("Worker resources differ from the host.");
  if (h.gate !== implement.gate || h.output !== implement.output || typeof h.model !== "string" ||
      h.delegates.length || h.limits.toolCalls > maxToolCalls) {
    throw new Error("Unsupported implement contract or capability.");
  }
  if (h.skillCatalog?.some(skill => skill.mode === "manual")) throw new Error("Unattended workers cannot invoke manual skills.");
  assertToolGrants(h.tools, [...tools, loadSkillTool]);
  if (!value.limits.artifacts || !h.limits.toolCalls || !h.tools.some(t => t.name === "edit" || t.name === "write")) {
    throw new Error("Delivery needs an editing tool, a tool call and capacity for a patch.");
  }
}
