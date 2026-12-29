import { createModels, type Model } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { zaiProvider } from "@earendil-works/pi-ai/providers/zai";
import type { ModelSize, ModelSizes, Reasoning } from "./runshape/core/index.ts";
import { codexCredentials } from "./auth.ts";
import { createPi, type Pi } from "./pi.ts";

export { createPi, type Pi };
export type { History, Parent, TurnListener } from "./pi.ts";

export const codexModelSizes = Object.freeze({
  large: "gpt-6.2-sol", medium: "gpt-6.1-terra", small: "gpt-6-luna",
} satisfies ModelSizes);

const zaiModelSizes = {
  large: "zai/glm-5.4", medium: "zai/glm-5.3", small: "zai/glm-5.3-flash",
} satisfies ModelSizes;

export function workflowTarget(model: string): { model: string; reasoning: Reasoning } {
  return { model, reasoning: model.startsWith("zai/") ? "high" : "medium" };
}

export function workflowProfile(name = "codex", overrides: Partial<Record<ModelSize, string>> = {}) {
  if (name !== "codex" && name !== "zai") throw new Error(`Unknown model profile "${name}". Expected codex or zai.`);
  const defaults = name === "zai" ? zaiModelSizes : codexModelSizes;
  return {
    large: workflowTarget(overrides.large ?? defaults.large),
    medium: workflowTarget(overrides.medium ?? defaults.medium),
    small: workflowTarget(overrides.small ?? defaults.small),
  } satisfies ModelSizes;
}

export function workflowModels(): Model<string>[] {
  return [
    ...openaiCodexProvider().getModels(),
    ...(process.env.ZAI_API_KEY ? zaiProvider().getModels() : []),
  ];
}

export async function createWorkflowPi(id: string): Promise<Pi> {
  if (!id.includes("/")) return createCodex(id);
  if (id.startsWith("openai-codex/")) return createCodex(id.slice("openai-codex/".length));
  if (!id.startsWith("zai/")) throw new Error(`Unsupported Pi workflow model: ${id}`);
  const models = createModels();
  models.setProvider(zaiProvider());
  const model = models.getModel("zai", id.slice(4));
  if (!model) throw new Error(`Unknown Pi Z.AI model: ${id}`);
  if (!(await models.checkAuth("zai"))) throw new Error("Set ZAI_API_KEY for Z.AI models.");
  return createPi(model, (m, context, options) => models.streamSimple(m, context, options));
}

export async function createCodex(id = process.env.PI_MODEL ?? codexModelSizes.large): Promise<Pi> {
  const models = createModels({ credentials: codexCredentials() });
  models.setProvider(openaiCodexProvider());
  const model = models.getModel("openai-codex", id);
  if (!model) throw new Error(`Unknown Pi Codex model: ${id}`);
  if ((await models.checkAuth("openai-codex"))?.type !== "oauth") {
    throw new Error("Missing Codex OAuth login. See the standalone Pi AI login instructions in README.md.");
  }
  return createPi(model, (m, context, options) => models.streamSimple(m, context, options));
}
