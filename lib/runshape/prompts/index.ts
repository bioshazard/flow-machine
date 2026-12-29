import { assertToolGrants, digest, harnessId, modelPolicy, toolId, validateSkillCatalog, type Harness, type ToolDefinition } from "../core/index.ts";

type Layers = Pick<Harness, "model" | "output" | "agents" | "skills" | "skillCatalog" | "instructions">;
export type Component = string | ToolDefinition;
export type PromptRecipe = Layers & { tools: readonly { name: string; id: string }[] };

function text(value: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error("Expected a nonempty string.");
}

export function componentId(value: string): string {
  text(value);
  // Unpaired surrogates would turn into replacement characters in UTF-8 storage.
  if (/[\uD800-\uDFFF]/u.test(value)) throw new Error("Invalid Unicode in prompt component.");
  return digest({ schema: "runshape.prompt-component/v1", text: value });
}

function reference(id: string) {
  if (typeof id !== "string" || !/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error("Invalid prompt component ID.");
}

function list(values: readonly string[], check: (value: string) => void) {
  if (!Array.isArray(values) || new Set(values).size !== values.length) throw new Error("Expected a list of unique values.");
  values.forEach(check);
}

export function promptId(recipe: PromptRecipe): string {
  const id = digest({ schema: "runshape.prompt/v1", recipe });
  for (const key of Object.keys(recipe)) {
    if (!["model", "tools", "output", "agents", "skills", "skillCatalog", "instructions"].includes(key)) {
      throw new Error(`Unknown prompt field: ${key}.`);
    }
  }
  const { model, tools, output, agents, skills, instructions } = recipe;
  modelPolicy(model);
  text(output);
  if (!Array.isArray(tools)) throw new Error("Expected tool references.");
  list(tools.map(tool => {
    if (Object.keys(tool).length !== 2) throw new Error("Expected a tool name and ID.");
    reference(tool.id);
    return tool.name;
  }), text);
  if (agents !== undefined) list(agents, reference);
  list(skills, reference);
  validateSkillCatalog(recipe);
  recipe.skillCatalog?.forEach(skill => reference(skill.body));
  reference(instructions);
  return id;
}

function mapLayers({ model, output, agents, skills, skillCatalog, instructions }: Layers,
  map: (value: string) => string): Layers {
  return {
    model: typeof model === "string" ? model : { ...model }, output,
    ...(agents && { agents: agents.map(map) }), skills: skills.map(map),
    ...(skillCatalog && { skillCatalog: skillCatalog.map(s => ({ ...s, body: map(s.body) })) }),
    instructions: map(instructions),
  };
}

export function capturePrompt(h: Harness, put: (id: string, value: Component) => void): PromptRecipe {
  harnessId(h);
  const layers = mapLayers(h, value => {
    const id = componentId(value);
    put(id, value);
    return id;
  });
  const tools = h.tools.map(tool => {
    const id = toolId(tool);
    put(id, structuredClone(tool));
    return { name: tool.name, id };
  });
  return { ...layers, tools };
}

export function resolvePrompt(base: Harness, recipe: PromptRecipe, read: (id: string, kind: "text" | "tool") => Component): Harness {
  harnessId(base);
  promptId(recipe);
  if (recipe.output !== base.output) throw new Error("Incompatible prompt output.");
  if (modelPolicy(recipe.model) !== modelPolicy(base.model)) throw new Error("Incompatible model policy.");
  if (recipe.tools.some(ref => !base.tools.some(tool => tool.name === ref.name))) {
    throw new Error("Prompt requests a tool not granted by the host.");
  }
  const tools = recipe.tools.map(({ name, id }) => {
    const tool = read(id, "tool");
    if (typeof tool === "string" || toolId(tool) !== id || tool.name !== name) {
      throw new Error(`Tool integrity check failed for ${name}.`);
    }
    return structuredClone(tool);
  });
  assertToolGrants(tools, base.tools);

  const { agents, skillCatalog, ...rest } = base;
  const prompt = mapLayers(recipe, id => {
    const value = read(id, "text");
    if (typeof value !== "string" || componentId(value) !== id) throw new Error(`Prompt component integrity check failed for ${id}.`);
    return value;
  });
  const harness = { ...rest, ...prompt, tools };
  harnessId(harness);
  return harness;
}
