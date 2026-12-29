export type ToolDefinition = {
  name: string;
  description: string;
  parameters: object;
};
export type CapabilityPolicy = {
  tools: readonly string[];
  delegates: readonly string[];
  toolCalls: number;
};
export type Slot = { input: string; result: string };
export const modelSizeNames = Object.freeze(["large", "medium", "small"] as const);
export type ModelSize = typeof modelSizeNames[number];
export type ModelAlias = ModelSize | "oracle";
export type ModelTarget = string | Readonly<{ model: string; reasoning?: Reasoning }>;
export type ModelSizes = Readonly<Record<ModelSize, ModelTarget>>;
export type ModelPolicy = string | { selection: "user" } | { selection: "size"; size: ModelSize };
export const reasoningLevels = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const);
export type Reasoning = typeof reasoningLevels[number];
export type CatalogSkill = {
  name: string;
  description: string;
  mode: "available" | "manual";
  body: string;
};
export type Harness = Slot & {
  output: string;
  instructions: string;
  agents?: readonly string[];
  model: ModelPolicy;
  reasoning?: Reasoning;
  promptCache?: "process";
  skills: readonly string[];
  skillCatalog?: readonly CatalogSkill[];
  tools: readonly ToolDefinition[];
  context: "fresh" | "fork" | "session";
  projection?: readonly string[];
  delegates: readonly string[];
  gate: string;
  resources?: string;
  limits: { wallMs: number; tokens: number; toolCalls: number; tokenAccounting?: "exclude-cache-reads" };
};
export type ContextPolicy = {
  inheritance: Harness["context"];
  projection: readonly string[];
};
export type ExecutionLifetime = "foreground" | "background";
export type Graph = {
  artifact: string;
  lock: string;
  entrypoint: string;
  slots: Record<string, Slot>;
  // A step can own several harness invocations, e.g. a parallel build.
  execution?: Record<string, ExecutionLifetime>;
};
export type Composition = {
  graph: Graph;
  bindings: Record<string, Harness>;
  segmentation: string;
  limits: { wallMs: number; transitions: number; artifacts: number };
};

export type Pin = Readonly<{
  process: string;
  snapshot: string;
  composition: string;
  assignment?: string;
  label?: string;
  revision?: number;
}>;
export type Target = { label: string } | { composition: string; assignment?: string };
export type Label = { revision: number; composition: string };
export type Evidence = {
  composition: string; evaluator: string; decision: "accept" | "reject"; reference: string;
  scope: "terminal_process"; evaluatedAt: number;
};
export type LabelChange = Label & {
  decision: "bootstrap" | "promotion" | "rollback";
  actor: string; reason: string; policy: string; at: number; previous?: string; evidence?: Evidence;
};
export type LabelRejection = Omit<LabelChange, "decision"> & {
  decision: "rejection"; previous: string; evidence: Evidence;
};
export interface Registry {
  publishHarness(harness: Harness, source: string): string;
  loadHarness(id: string): Harness;
  publish(value: Composition, source: string): string;
  load(id: string): Composition;
  provenance(id: string): string[];
  start(key: string, target: Target): Pin;
  resume(process: string): Pin;
  move(label: string, expectedRevision: number, composition: string,
    actor: string, reason: string, evidence?: Evidence): LabelChange;
  rollback(label: string, expectedRevision: number, composition: string,
    actor: string, reason: string, evidence: Evidence): LabelChange;
  label(name: string): Label | undefined;
  audit(name: string): (LabelChange | LabelRejection)[];
  history(name: string): LabelChange[];
}

// Serialized records are append-only. A transaction must serialize writers
// and roll back every append if its callback throws.
export interface Storage {
  atomic<T>(run: () => T): T;
  read(key: string): string[];
  append(key: string, value: string): void;
}
