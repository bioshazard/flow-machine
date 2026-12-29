import { modelSizeNames, type ExecutionLifetime, type Graph, type ModelPolicy, type ModelAlias, type ToolDefinition } from "./types.ts";

export function fields<T extends object>(value: T, keys: (keyof T)[]) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object.");
  for (const key of Object.keys(value)) {
    if (!keys.includes(key as keyof T)) throw new Error(`Unknown field: ${key}.`);
  }
}

export function text(value: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error("Expected a nonempty string.");
}

export function executionLifetime(graph: Graph, step: string): ExecutionLifetime {
  text(step);
  if (!graph.execution || !Object.hasOwn(graph.execution, step)) return "foreground";
  const lifetime = graph.execution[step];
  if (lifetime !== "foreground" && lifetime !== "background") throw new Error("Invalid execution lifetime for " + step + ".");
  return lifetime;
}

// Authoring aliases resolve before a policy enters the content-addressed release.
export function modelSize(name: ModelAlias) {
  const size = name === "oracle" ? "large" : name;
  if (!modelSizeNames.includes(size)) throw new Error("Invalid model size.");
  return { selection: "size", size } as const;
}

export function modelPolicy(model: ModelPolicy) {
  if (typeof model === "string") {
    text(model);
    return "fixed";
  }
  if (model?.selection === "user") {
    fields(model, ["selection"]);
    return "user";
  }
  if (model?.selection === "size" && modelSizeNames.includes(model.size)) {
    fields(model, ["selection", "size"]);
    return "size";
  }
  throw new Error("Invalid model policy.");
}

export function names(values: readonly string[]) {
  if (!Array.isArray(values) || new Set(values).size !== values.length) {
    throw new Error("Expected unique names.");
  }
  values.forEach(text);
}

export function validateInheritance(value: string) {
  if (!["fresh", "fork", "session"].includes(value)) throw new Error("Invalid context policy.");
}

export function limit(value: number, min = 1, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error("Invalid release limits.");
}

export function validateTool(tool: ToolDefinition) {
  fields(tool, ["name", "description", "parameters"]);
  text(tool.name);
  text(tool.description);
  const schema = tool.parameters;
  if (!schema || typeof schema !== "object" || Array.isArray(schema) ||
      !("type" in schema) || schema.type !== "object") {
    throw new Error("Expected an object schema for tool parameters.");
  }
}

export function validateTools(tools: readonly ToolDefinition[]) {
  if (!Array.isArray(tools)) throw new Error("Expected tool definitions.");
  tools.forEach(validateTool);
  names(tools.map(tool => tool.name));
}
