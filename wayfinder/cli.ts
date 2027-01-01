import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { gitlab, sessionGitlab } from "../lib/context/gitlab.ts";
import { t3Session } from "../lib/t3-session.ts";
import { web } from "../lib/context/web.ts";
import { parseArgs } from "node:util";
import { workflowModels } from "../lib/index.ts";
import { modelSizeNames } from "../lib/runshape/core/index.ts";
import { serve } from "../lib/acp/index.ts";
import { backend } from "./adapters/acp.ts";
import { open, personalSkills, wayfinderModels, workflowModel } from "./compose.ts";
import { profile } from "./recipes.ts";
import { budgetProfile, type BudgetProfile } from "./release.ts";

const usage = "Usage: bun wayfinder/cli.ts [--web] [--gitlab-session] [--gitlab namespace/project]... [--source URL]... --check <executable> [args...]";

export function provider(args: string[], defaultBudget: BudgetProfile = "standard") {
  const split = args.indexOf("--check");
  const check = args.slice(split + 1);
  if (split < 0 || !check[0]) {
    throw new Error(usage);
  }
  const { values } = parseArgs({
    args: args.slice(0, split), options: {
      "gitlab-session": { type: "boolean" },
      source: { type: "string", multiple: true }, gitlab: { type: "string", multiple: true }, web: { type: "boolean" },
    },
  });
  const sources = values.source;
  const catalog = new Map(workflowModels().map(model => [
    model.provider === "openai-codex" ? model.id : `${model.provider}/${model.id}`, model,
  ]));
  const models = Array.from(catalog, ([id, { name }]) => ({ id, name, images: false }));
  function configured(key: string) {
    return process.env[key]?.trim().replace(/^openai-codex\//, "");
  }
  function available(key: string, id: string) {
    const model = catalog.get(id);
    if (!model) {
      throw new Error(`Unavailable model for ${key}. Check the Pi catalog and provider configuration.`);
    }
    return model;
  }
  models.unshift({ id: workflowModel, name: "Workflow models", images: false });
  const preferred = configured("PI_MODEL") ?? workflowModel;
  if (preferred !== workflowModel) available("PI_MODEL", preferred);
  models.sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred));

  const recipe = profile(process.env.WAYFINDER_PROFILE ?? "reference");
  const configuredBudget = budgetProfile(process.env.FLOW_BUDGET_PROFILE?.trim() || defaultBudget);
  return backend(models, ({ authorizeCommand, authorizeTool, stdioServer, budget, ...options }) => {
    const tuning = { profile: recipe, budget: budget ?? configuredBudget };
    const session = t3Session(stdioServer, authorizeTool);
    const authorize = authorizeCommand ?? (async () => false);
    const context = [
      ...(session?.sources ?? []),
      ...(values.web ? [web(process.env.BRAVE_SEARCH_API_KEY)] : []),
      ...(values["gitlab-session"] ? [sessionGitlab(authorize)] : []),
      ...(values.gitlab ?? []).map(project => gitlab(project, authorize)),
    ];
    if (options.resume) return open({ ...options, check, sources, context, authorizeCommand, hostTools: session?.tools, tuning });
    const modelSizes = wayfinderModels(process.env.FLOW_MODEL_PROFILE?.trim(), {
      large: configured("FLOW_MODEL_LARGE"),
      medium: configured("FLOW_MODEL_MEDIUM"),
      small: configured("FLOW_MODEL_SMALL"),
    });
    for (const size of modelSizeNames) {
      const key = size.toUpperCase();
      const target = modelSizes[size];
      const model = available("FLOW_MODEL_" + key, target.model);
      const requested = process.env["FLOW_REASONING_" + key]?.trim() ?? target.reasoning;
      const supported = getSupportedThinkingLevels(model);
      const level = supported.find(value => value === requested);
      if (!level) throw new Error(`Choose FLOW_REASONING_${key} for ${target.model} from ${supported.join(", ")}.`);
      target.reasoning = level;
    }
    return open({ ...options, check, sources, context, authorizeCommand, hostTools: session?.tools, tuning, modelSizes });
  }, { model: workflowModel, budget: configuredBudget, nestedWorkers: process.env.WAYFINDER_NESTED_WORKERS === "1" }, personalSkills());
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args[0] === "--help") console.log(usage);
  else await serve(provider(args));
}
