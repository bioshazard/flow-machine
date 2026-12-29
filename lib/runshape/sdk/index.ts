import {
  compositionId, digest, harnessId, modelSizeNames, reasoningLevels,
  type Composition, type Harness, type ModelSizes, type ModelTarget, type Pin, type Reasoning,
} from "../core/index.ts";
import { calls, type FinishCall } from "./calls.ts";
import type { Trace } from "./recovery.ts";

export { executionScope } from "./execution.ts";
export { recoverInterrupted, type Trace } from "./recovery.ts";
export type { FinishCall } from "./calls.ts";

type Failure = "failed" | "cancelled" | "exhausted";
type Status = Failure | "completed" | "continued" | "interrupted";
export type Receipt<R> = { invocation: string; artifacts: readonly string[] } & (
  | { status: "completed"; value: R }
  | { status: Failure; reason: string }
);

export type TokenBreakdown = { input: number; output: number; cacheRead: number; cacheWrite: number };
// Live display data travels beside the event. Only the request and response
// digests belong in the durable trace.
export type ToolDisplay = { title: string; input?: Readonly<Record<string, string | number | boolean>> };
export type Hooks = {
  signal: AbortSignal;
  readonly promptCacheKey?: string;
  invocation: string;
  turn(tokens: number, breakdown?: TokenBreakdown, context?: { used: number; size: number }): void;
  model(request?: unknown): FinishCall;
  tool(name: string, request?: unknown, display?: ToolDisplay): FinishCall;
  artifact(id: string): void;
};

type Validator<T> = (v: unknown) => v is T;
export type ResolvedHarness = Omit<Harness, "model"> & { model: string };
type Contract = Pick<Harness, "input" | "output" | "result" | "gate" | "resources">;
type Definition<I, O, R, C> = {
  model?(context: C): ModelTarget;
  contract: Contract;
  input: Validator<I>;
  output: Validator<O>;
  result: Validator<R>;
  execute(harness: ResolvedHarness, hooks: Hooks, input: I, context: C): Promise<{ output: unknown; artifacts?: readonly string[] }>;
  gate(output: NoInfer<O>, artifacts: readonly string[], input: I, signal: AbortSignal): R | Promise<R>;
};

export type Session = ReturnType<typeof openSession>;
const invoke = Symbol("invoke");
const installed = Symbol("installed");
type Binding = { [installed]: { slot: string; contract: Contract } };

// Bind once in the graph. Reuse the same recipe across transitions and sessions.
export function bindHarness<I, O, R, C = void>(slot: string, definition: Definition<I, O, R, C>) {
  const recipe = Object.freeze({ ...definition, slot, contract: Object.freeze({ ...definition.contract }) });
  const call = (session: Session, input: I, signal: AbortSignal, context: C) =>
    session[invoke](slot, input, signal, recipe, context);
  return Object.freeze(Object.assign(call, { [installed]: recipe }));
}

// The host supplies its installed code independently of the selected release.
// Every segment uses this same closed set of functions, even before first use.
export function bindGraph(host: Pick<Composition, "graph" | "segmentation">, bindings: readonly Binding[]) {
  const identity = digest({ graph: host.graph, segmentation: host.segmentation });
  const recipes = new Map(bindings.map(binding => [binding[installed].slot, binding[installed]]));
  const slots = Object.keys(host.graph.slots);
  if (recipes.size !== bindings.length || recipes.size !== slots.length || slots.some(slot => !recipes.has(slot))) {
    throw new Error("Install exactly one binding per graph slot.");
  }
  return (options: SessionOptions) => {
    const { graph, segmentation, bindings } = options.composition;
    if (digest({ graph, segmentation }) !== identity) throw new Error("Installed graph or dependencies differ.");
    for (const [slot, { contract }] of recipes) {
      if ((["input", "output", "result", "gate", "resources"] as const).some(k => contract[k] !== bindings[slot]?.[k])) {
        throw new Error("Slot contract mismatch: " + slot);
      }
    }
    return openSession(options, recipes);
  };
}

// Observe late rejections even when cancellation won the race.
export function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

class Exhausted extends Error {}

function deadline(ms: number) {
  const end = performance.now() + ms;
  const controller = new AbortController();
  const exhaust = (reason: string) => controller.abort(new Exhausted(reason));
  const fail = (reason: string) => controller.abort(new Error(reason));
  // A synchronous state loop can starve the timer.
  const check = () => {
    if (performance.now() >= end) exhaust("Wall time exhausted.");
  };
  const timer = setTimeout(() => exhaust("Wall time exhausted."), ms);
  return { signal: controller.signal, exhaust, fail, check, stop: () => clearTimeout(timer) };
}

type SessionOptions = {
  pin: Pin;
  composition: Composition;
  modelSizes?: ModelSizes;
  emit(event: Trace, display?: ToolDisplay | string): void;
  previous?: string;
  input?: unknown;
  environment?: unknown;
  state?: unknown;
};

function modelProfile(target: ModelTarget, name: string): { model: string; reasoning?: Reasoning } {
  const profile = typeof target === "string" ? { model: target } : target;
  if (!profile || typeof profile !== "object" || Array.isArray(profile) ||
      Object.keys(profile).some(key => key !== "model" && key !== "reasoning")) {
    throw new Error(`Invalid profile for ${name}.`);
  }
  const { model, reasoning } = profile;
  if (typeof model !== "string" || !model.trim() || model !== model.trim()) throw new Error(`Expected a model ID for ${name}.`);
  if (reasoning !== undefined && !reasoningLevels.includes(reasoning)) throw new Error(`Invalid reasoning level for ${name}.`);
  return reasoning === undefined ? { model } : { model, reasoning };
}

export function resolveModelTarget(target: ModelTarget, reasoning?: Reasoning) {
  const profile = modelProfile(target, "model target");
  if (reasoning === undefined) return profile;
  if (!reasoningLevels.includes(reasoning)) throw new Error("Invalid reasoning level.");
  return { model: profile.model, reasoning };
}

// An installation can persist this same validated mapping when an effort first opens.
export function snapshotModelSizes(sizes: ModelSizes): ModelSizes {
  const snapshot = { ...sizes };
  for (const size of modelSizeNames) {
    const target = snapshot[size];
    const profile = modelProfile(target, `modelSizes.${size}`);
    snapshot[size] = typeof target === "string" ? target : Object.freeze(profile);
  }
  if (Object.keys(snapshot).length !== modelSizeNames.length) throw new Error("Unknown modelSizes key.");
  return Object.freeze(snapshot);
}

function openSession(options: SessionOptions, recipes: ReadonlyMap<string, object>) {
  const { pin, emit, previous, input, environment, state, composition } = options;
  const { snapshot, ...selection } = pin;
  if (snapshot !== digest(selection) || compositionId(composition) !== pin.composition) {
    throw new Error("Invalid process pin or mismatched composition.");
  }
  const { limits, bindings, graph, segmentation } = structuredClone(composition);
  const modelSizes = options.modelSizes === undefined ? undefined : snapshotModelSizes(options.modelSizes);
  if (!modelSizes) {
    for (const [slot, { model }] of Object.entries(bindings)) {
      if (typeof model !== "string" && model.selection === "size") {
        throw new Error(`Missing modelSizes for ${slot} (${model.size}).`);
      }
    }
  }
  const run = crypto.randomUUID();
  const record = (type: string, fields: Record<string, unknown>, display?: ToolDisplay | string) =>
    emit({ run, at: Date.now(), type, ...fields }, display);
  record("run.start", {
    ...pin, ...(previous && { previous }), protocol: "runshape/v1",
    executor: digest({ artifact: graph.artifact, lock: graph.lock }),
    graph: digest({ schema: "runshape.graph/v1", graph, segmentation, limits }),
    input: digest(input ?? null), state: digest(state ?? null),
    environment: digest(modelSizes ? { environment: environment ?? null, modelSizes } : environment ?? null),
  });

  const budget = deadline(limits.wallMs);
  let closed = false;
  let pending = 0;
  const used = { transitions: 0, artifacts: 0, tokens: 0, toolCalls: 0 };

  function active() {
    if (closed) throw new Error("Session closed.");
    budget.check();
    budget.signal.throwIfAborted();
  }

  function beforeTransition() {
    active();
    if (used.transitions >= limits.transitions) budget.exhaust("Transition budget exhausted.");
    budget.signal.throwIfAborted();
  }

  function transition(actor: string, from: string, to: string, event: string) {
    beforeTransition();
    used.transitions++;
    record("transition", { actor, from, to, event });
  }

  async function runHarness<I, O, R, C>(
    slot: string, input: I, caller: AbortSignal, recipe: Definition<I, O, R, C>, context: C,
  ): Promise<Receipt<R>> {
    active();
    if (!Object.hasOwn(bindings, slot) || !Object.hasOwn(graph.slots, slot)) throw new Error("Unknown slot.");
    const harness = bindings[slot];
    const invocation = crypto.randomUUID();
    const artifacts: string[] = [];
    const span = (type: string, fields: Record<string, unknown>, display?: ToolDisplay | string) =>
      record(type, { invocation, ...fields }, display);
    pending++;
    const local = deadline(harness.limits.wallMs);
    const signal = AbortSignal.any([caller, budget.signal, local.signal]);
    const log = calls(span);
    let model = typeof harness.model === "string" ? harness.model : undefined;
    let reasoning = harness.reasoning;
    const excludeCacheReads = harness.limits.tokenAccounting === "exclude-cache-reads";
    let tokens = 0;
    let budgetTokens = 0;
    let toolCalls = 0;
    let ended = false;
    function check() {
      if (ended) throw new Error("Invocation ended.");
      budget.check();
      local.check();
      signal.throwIfAborted();
    }
    const hooks: Hooks = {
      signal, invocation,
      // Only an affinity hint. Never share a provider conversation or tool history.
      ...(harness.promptCache === "process" && { promptCacheKey: snapshot.slice(7) }),
      model(request) {
        check();
        const { finish } = log.start({ kind: "model", model: model! }, request);
        check();
        return finish;
      },
      turn(count, usage, context) {
        check();
        const breakdown = usage === undefined ? undefined : {
          input: usage?.input, output: usage?.output, cacheRead: usage?.cacheRead, cacheWrite: usage?.cacheWrite,
        };
        const counts = breakdown ? [count, ...Object.values(breakdown)] : [count];
        if (counts.some(n => !Number.isSafeInteger(n) || n < 0)) {
          local.fail("Invalid token usage.");
          signal.throwIfAborted();
        }
        tokens += count;
        used.tokens += count;
        // Only discount cache reads when the provider accounts for the entire turn.
        const cached = excludeCacheReads && breakdown &&
          breakdown.input + breakdown.output + breakdown.cacheWrite + breakdown.cacheRead === count
          ? breakdown.cacheRead : 0;
        budgetTokens += count - cached;
        // Window occupancy describes this call only. Missing telemetry must
        // neither change the token budget nor invalidate a measured turn.
        const window = context && Number.isSafeInteger(context.used) && Number.isSafeInteger(context.size) &&
          context.used >= 0 && context.size > 0 && context.used <= context.size
          ? { contextUsed: context.used, contextSize: context.size } : undefined;
        span("turn", { tokens: count, ...(breakdown && { breakdown }), ...window, ...log.modelCall() });
        if (budgetTokens > harness.limits.tokens) local.exhaust("Token budget exhausted.");
        check();
      },
      tool(name, request, display) {
        check();
        const declared = harness.tools.some(tool => tool.name === name);
        if (!declared || toolCalls >= harness.limits.toolCalls) {
          log.deny(declared ? name : undefined, request);
          if (!declared) local.fail("Undeclared tool.");
          else local.exhaust("Tool budget exhausted.");
          check();
        }
        const { call, finish } = log.start({ kind: "tool", name, policy: "allowed" }, request);
        toolCalls++;
        used.toolCalls++;
        span("tool", { name, call }, display);
        check();
        return finish;
      },
      artifact(id) {
        check();
        if (typeof id !== "string" || !id.trim() || id !== id.trim()) local.fail("Invalid artifact ID.");
        if (used.artifacts >= limits.artifacts) budget.exhaust("Artifact budget exhausted.");
        check();
        used.artifacts++;
        artifacts.push(id);
        span("artifact", { digest: digest(id) });
      },
    };

    let receipt: Receipt<R>;
    let result: string | undefined;
    let stage = "contract";
    try {
      try {
        check();
        if (recipes.get(slot) !== recipe) throw new Error("Slot bound to another recipe.");
        const selected = typeof harness.model !== "string" && harness.model.selection === "size"
          ? modelSizes![harness.model.size] : recipe.model?.(context);
        if (model && selected !== undefined && selected !== model) throw new Error("Cannot override a fixed model.");
        if (!model && selected !== undefined) {
          ({ model, reasoning } = resolveModelTarget(selected, harness.reasoning));
        }
        if (typeof model !== "string" || !model.trim()) throw new Error("Missing user-selected model.");
      } finally {
        span("harness.start", {
          slot, model: typeof model === "string" && model.trim() ? model : null, harness: harnessId(harness),
          ...(reasoning !== undefined && { reasoning }),
        });
      }
      stage = "input";
      if (!recipe.input(input)) throw new Error("Invalid harness input.");
      // The gate must see exactly what was recorded, even if the caller
      // or executor edits its working copy while awaiting the model.
      const inputId = digest(input);
      const gateInput = structuredClone(input);
      span("input", { digest: inputId });
      stage = "execute";
      const resolved = structuredClone({ ...harness, model, ...(reasoning !== undefined && { reasoning }) });
      const request = structuredClone(gateInput);
      check();
      const reply = await abortable(recipe.execute(resolved, hooks, request, context), signal);
      check();
      reply.artifacts?.forEach(hooks.artifact);
      Object.freeze(artifacts);
      stage = "output";
      const { output } = reply;
      if (!recipe.output(output)) throw new Error("Invalid executor output.");
      const outputId = digest(output);
      const gateOutput = structuredClone(output);
      stage = "gate";
      check();
      const gate = log.start({ kind: "gate", gate: harness.gate }, gateOutput);
      span("gate", { gate: harness.gate, output: outputId, call: gate.call });
      check();
      const value = await abortable(Promise.resolve(recipe.gate(gateOutput, artifacts, gateInput, signal)), signal);
      check();
      stage = "result";
      if (!recipe.result(value)) throw new Error("Invalid gate result.");
      const resultId = digest(value);
      check();
      gate.finish("completed", value);
      check();
      result = resultId;
      receipt = { invocation, artifacts, status: "completed", value };
    } catch (error) {
      budget.check();
      local.check();
      const status = signal.reason instanceof Exhausted ? "exhausted" : caller.aborted ? "cancelled" : "failed";
      const cause = signal.reason ?? error;
      receipt = { invocation, artifacts, status, reason: cause instanceof Error ? cause.message : String(cause) };
    } finally {
      pending--;
      ended = true;
      local.stop();
    }
    log.close(receipt.status);
    span("harness.end", {
      status: receipt.status, tokens, toolCalls,
      ...(excludeCacheReads && { budgetTokens }),
      ...(result ? { result } : { stage }),
    });
    return receipt;
  }

  function close(status: Status, checkpoint?: string) {
    if (closed || pending) throw new Error("Cannot close a closed or busy session.");
    if (status === "continued" && !checkpoint?.trim()) throw new Error("Continuation requires a checkpoint.");
    budget.check();
    budget.stop();
    closed = true;
    record("run.end", { status: budget.signal.aborted ? "exhausted" : status, ...(checkpoint && { checkpoint }), ...used });
  }

  return { run, signal: budget.signal, beforeTransition, transition, [invoke]: runHarness, close };
}
