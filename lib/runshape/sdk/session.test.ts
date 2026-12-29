import { expect, test } from "bun:test";
import { createActor, createMachine, toPromise } from "xstate";
import { compositionId, digest, harnessId, modelSize, modelSizeNames, type Composition, type ModelSizes } from "../core/index.ts";
import { executePi } from "../pi/index.ts";
import { inspectSession } from "../xstate/index.ts";
import { bindGraph, bindHarness, resolveModelTarget, snapshotModelSizes, type Hooks, type Trace } from "./index.ts";

const contract = { input: digest("task"), output: digest("score"), gate: digest("grade"), result: digest("passed") };
const composition: Composition = {
  graph: {
    artifact: digest("build"), lock: digest("lock"), entrypoint: "main",
    slots: { review: { input: digest("task"), result: digest("passed") } },
  },
  bindings: {
    review: {
      ...contract, instructions: "secret instructions", model: "test",
      tools: [{ name: "check", description: "Check the task.", parameters: { type: "object" } }],
      context: "fresh", delegates: [], skills: [], limits: { wallMs: 1000, tokens: 10, toolCalls: 1 },
    },
  },
  segmentation: "at-checkpoint",
  limits: { wallMs: 2000, transitions: 1, artifacts: 1 },
};
const signal = new AbortController().signal;
const call = {
  contract,
  input: (v: unknown) => typeof v === "string",
  output: (v: unknown) => typeof v === "number",
  result: (v: unknown) => typeof v === "boolean",
  execute: async () => ({ output: 0 }),
  gate: (score: number) => score > 5,
};

function fixture(review: Parameters<typeof bindGraph>[1][number], value = composition, previous?: string) {
  const openSession = bindGraph(composition, [review]);
  const selection = { process: "p", assignment: "a", composition: compositionId(value) };
  const pin = { ...selection, snapshot: digest(selection) };
  const events: Trace[] = [];
  const options = {
    pin, composition: value, previous, emit: (e: Trace) => events.push(e),
    environment: { key: "secret environment" }, state: "secret state", input: "secret input",
  };
  const session = openSession(options);
  return { session, events, options, openSession };
}

test("a session pins the selection policy and records the chosen model for each invocation", async () => {
  const value = structuredClone(composition);
  const h = value.bindings.review;
  h.context = "session";
  h.model = { selection: "user" };
  const models: string[] = [];
  const review = bindHarness("review", {
    ...call, model: (context: string) => context,
    async execute(resolved, _, input, context) {
      expect(input).toBe("task");
      expect(resolved.model).toBe(context);
      models.push(resolved.model);
      return { output: 1 };
    },
  });
  const { session, events } = fixture(review, value);
  for (const model of ["", " ", "first", "provider/second"]) {
    const receipt = await review(session, "task", signal, model);
    expect(receipt.status).toBe(model?.trim() ? "completed" : "failed");
  }
  session.close("completed");
  expect(models).toEqual(["first", "provider/second"]);
  const starts = events.filter(e => e.type === "harness.start").slice(-2);
  expect(starts.map(e => e.model)).toEqual(models);
  expect(starts.map(e => e.harness)).toEqual(models.map(() => harnessId(h)));
});

test("a caller cannot override a fixed model or publish an unknown model policy", async () => {
  const review = bindHarness("review", { ...call, model: (model: string) => model });
  const { session } = fixture(review);
  const rejected = await review(session, "task", signal, "other");
  expect(rejected).toMatchObject({ status: "failed", reason: "Cannot override a fixed model." });
  expect((await review(session, "task", signal, "test")).status).toBe("completed");
  session.close("completed");
  for (const model of [null, " ", { selection: "unknown" }, { selection: "user", extra: true }]) {
    const value = structuredClone(composition);
    Object.assign(value.bindings.review, { model });
    expect(() => compositionId(value)).toThrow();
  }
});

test("a release pins sizes while each session snapshots the consumer's models", async () => {
  const value = structuredClone(composition);
  const observed: string[] = [];
  const calls = modelSizeNames.map(size => {
    value.graph.slots[size] = composition.graph.slots.review;
    value.bindings[size] = { ...composition.bindings.review, model: modelSize(size) };
    return bindHarness(size, {
      ...call,
      model() { throw new Error("Unexpected user selection"); },
      async execute(h, hooks) {
        observed.push(h.model);
        hooks.model()("completed");
        return { output: 1 };
      },
    });
  });
  delete value.graph.slots.review;
  delete value.bindings.review;
  const open = bindGraph(value, calls);
  const selection = { process: "sizes", composition: compositionId(value) };
  const events: Trace[] = [];
  const options = { composition: value, pin: { ...selection, snapshot: digest(selection) }, emit: (e: Trace) => events.push(e) };
  const modelSizes = { large: "p/big", medium: "q/middle", small: "q/tiny" };
  for (const invalid of [undefined, {}, { ...modelSizes, small: " " }, { ...modelSizes, extra: "x" }]) {
    expect(() => open({ ...options, modelSizes: invalid as ModelSizes })).toThrow("modelSizes");
  }
  for (const small of [null, [], {}, { model: " q/tiny" }, { model: "x", reasoning: "huge" }, { model: "x", extra: true }]) {
    expect(() => open({ ...options, modelSizes: { ...modelSizes, small } as ModelSizes })).toThrow("modelSizes.small");
  }
  expect(events).toHaveLength(0);
  for (const large of ["p/big", "r/big"]) {
    modelSizes.large = large;
    const session = open({ ...options, modelSizes });
    modelSizes.large = "changed";
    for (const run of calls) expect((await run(session, "task", signal)).status).toBe("completed");
    session.close("completed");
  }
  expect(observed).toEqual(["p/big", "q/middle", "q/tiny", "r/big", "q/middle", "q/tiny"]);
  expect(events.filter(e => e.type === "harness.start").map(e => e.model)).toEqual(observed);
  expect(events.filter(e => e.type === "call.start" && e.kind === "model").map(e => e.model)).toEqual(observed);
  const [first, second] = events.filter(e => e.type === "run.start");
  expect(first.composition).toBe(second.composition);
  expect(first.environment).not.toBe(second.environment);
});

test("a profile supplies session defaults while an explicit harness level wins", async () => {
  const value = structuredClone(composition);
  value.bindings.review.model = modelSize("large");
  value.bindings.quick = { ...value.bindings.review, reasoning: "off" };
  value.graph.slots.quick = value.graph.slots.review;
  const observed: { model: string; reasoning: string | undefined }[] = [];
  const calls = ["review", "quick"].map(slot => bindHarness(slot, {
    ...call,
    async execute({ model, reasoning }) {
      observed.push({ model, reasoning });
      return { output: 1 };
    },
  }));
  const open = bindGraph(value, calls);
  const selection = { process: "profiles", composition: compositionId(value) };
  const events: Trace[] = [];
  const options = { composition: value, pin: { ...selection, snapshot: digest(selection) }, emit: (e: Trace) => events.push(e) };
  const model = "p/big";
  expect(resolveModelTarget(model)).toEqual({ model });
  for (const reasoning of ["medium", "high"] as const) {
    const large = { model, reasoning };
    const modelSizes = { large, medium: model, small: model };
    const snapshot = snapshotModelSizes(modelSizes);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.large)).toBe(true);
    const session = open({ ...options, modelSizes });
    large.model = "changed";
    for (const run of calls) expect((await run(session, "task", signal)).status).toBe("completed");
    session.close("completed");
  }
  expect(observed).toEqual(["medium", "off", "high", "off"].map(reasoning => ({ model, reasoning })));
  expect(events.filter(e => e.type === "harness.start").map(({ model, reasoning }) => ({ model, reasoning }))).toEqual(observed);
  const [first, second] = events.filter(e => e.type === "run.start");
  expect(first.composition).toBe(second.composition);
  expect(first.environment).not.toBe(second.environment);
});

test("an installed graph rejects unresolved or duplicate slots and foreign builds before run.start", () => {
  const review = bindHarness("review", call);
  expect(() => bindGraph(composition, [])).toThrow("one binding");
  expect(() => bindGraph(composition, [review, review])).toThrow("one binding");
  expect(() => bindGraph(composition, [bindHarness("other", call)])).toThrow("one binding");
  const open = bindGraph(composition, [review]);
  const events: Trace[] = [];
  for (const field of ["artifact", "lock"] as const) {
    const foreign = structuredClone(composition);
    foreign.graph[field] = digest("unknown");
    const selection = { process: "p", composition: compositionId(foreign) };
    expect(() => open({
      composition: foreign, pin: { ...selection, snapshot: digest(selection) }, emit: e => events.push(e),
    })).toThrow("Installed graph");
  }
  expect(events).toEqual([]);
});

test("a graph keeps its installed recipe across parallel calls and continuation sessions", async () => {
  const definition = { ...call, contract: { ...contract } };
  const review = bindHarness("review", definition);
  const { session, options, openSession } = fixture(review);
  const replacement = bindHarness("review", { ...call, gate: () => true });
  definition.gate = () => true;
  definition.contract.gate = "changed";
  expect(session).not.toHaveProperty("invoke");
  const first = review(session, "task", signal);
  expect(await replacement(session, "task", signal)).toMatchObject({
    status: "failed", reason: "Slot bound to another recipe.",
  });
  expect(await first).toMatchObject({ status: "completed", value: false });
  expect(await review(session, "retry", signal)).toMatchObject({ status: "completed", value: false });
  session.close("completed");
  const next = openSession({ ...options, previous: session.run });
  expect(await replacement(next, "task", signal)).toMatchObject({ status: "failed" });
  expect(await review(next, "task", signal)).toMatchObject({ status: "completed", value: false });
  next.close("completed");
});

test("the gate and receipt are isolated from changes to caller and executor data", async () => {
  const request = { criteria: ["A", "B"] };
  const output = { checks: ["A"] };
  const artifacts = ["patch"];
  const report = (v: unknown): v is typeof output => Array.isArray((v as typeof output)?.checks);
  const review = bindHarness("review", {
    contract, output: report, result: report,
    input: (v: unknown): v is typeof request => Array.isArray((v as typeof request)?.criteria),
    async execute(_, _hooks, input) {
      await Promise.resolve();
      expect(input.criteria).toEqual(["A", "B"]);
      input.criteria.pop();
      return { output, artifacts };
    },
    async gate(value, ids, input) {
      output.checks.push("B");
      artifacts[0] = "changed";
      expect(ids).toEqual(["patch"]);
      expect(Object.isFrozen(ids)).toBe(true);
      expect(input.criteria).toEqual(["A", "B"]);
      return value;
    },
  });
  const { session, events } = fixture(review);
  const pending = review(session, request, signal);
  request.criteria.pop();
  const receipt = await pending;
  output.checks.length = 0;
  expect(receipt).toMatchObject({ status: "completed", artifacts: ["patch"], value: { checks: ["A"] } });
  expect(events.find(e => e.type === "gate")?.output).toBe(digest({ checks: ["A"] }));
  session.close("completed");
});

test("blank artifact IDs cannot satisfy a gate requiring a patch", async () => {
  const review = bindHarness("review", {
    ...call,
    async execute() { return { output: 1, artifacts: [" "] }; },
    gate: (_, ids) => ids.length > 0,
  });
  const { session } = fixture(review);
  expect(await review(session, "task", signal)).toMatchObject({
    status: "failed", reason: "Invalid artifact ID.", artifacts: [],
  });
  session.close("failed");
});

test("parallel reviews with the same score and tool attempt cannot share evidence", async () => {
  const review = bindHarness("review", {
    ...call,
    async execute(_, hooks, input, passed: boolean) {
      const finish = hooks.tool("check", input);
      finish(passed ? "completed" : "failed");
      if (passed) hooks.artifact("passed:" + input);
      return { output: 10 };
    },
    gate: (score, artifacts, input) => score > 5 && artifacts.includes("passed:" + input),
  });
  const { session, events } = fixture(review);
  const [verified, unverified] = await Promise.all([
    review(session, "commit", signal, true),
    review(session, "commit", signal, false),
  ]);
  session.close("completed");
  expect(verified).toMatchObject({ status: "completed", value: true, artifacts: ["passed:commit"] });
  expect(unverified).toMatchObject({ status: "completed", value: false, artifacts: [] });
  expect(events.filter(e => e.type === "artifact").map(e => e.invocation)).toEqual([verified.invocation]);
  expect(events.at(-1)).toMatchObject({ toolCalls: 2, artifacts: 1 });
});

test("the stateless Pi adapter rejects live sessions and unresolved model choices before connecting", async () => {
  const hooks = { signal, invocation: "test", turn() {}, model: () => () => {}, tool: () => () => {}, artifact() {} };
  let connections = 0;
  const request = { schema: {}, input: "", async connect() { connections++; throw new Error("unexpected"); } };
  const h = composition.bindings.review;
  await expect(executePi({ ...h, context: "session" }, hooks, request)).rejects.toThrow("context");
  await expect(executePi({ ...h, model: { selection: "user" } }, hooks, request)).rejects.toThrow("model");
  expect(connections).toBe(0);
});

test("a negative gate result is successful execution with attributable, redacted evidence", async () => {
  const review = bindHarness("review", {
    ...call,
    async execute(harness, hooks, input) {
      expect(harness.model).toBe("test");
      if (input === "retry") return { output: 1 };
      hooks.turn(2);
      hooks.tool("check")("completed");
      harness.model = "changed";
      return { output: 0, artifacts: ["secret artifact"] };
    },
    gate(score, artifacts, input) {
      expect(artifacts).toEqual(input === "retry" ? [] : ["secret artifact"]);
      return score > 5;
    },
  });
  const { session, events, options } = fixture(review);
  const first = await review(session, "secret task", signal);
  const retry = await review(session, "retry", signal);
  expect(first).toMatchObject({ status: "completed", value: false });
  expect(retry.status).toBe("completed");
  expect(retry.invocation).not.toBe(first.invocation);
  expect(events[0]).toMatchObject({ ...options.pin, type: "run.start", input: digest("secret input") });
  expect(events.filter(e => e.type === "harness.start").map(e => e.model)).toEqual(["test", "test"]);
  expect(events.find(e => e.type === "gate")).toMatchObject({ invocation: first.invocation, output: digest(0) });
  expect(events.find(e => e.type === "harness.end")).toMatchObject({ result: digest(false) });
  expect(() => session.close("continued")).toThrow("checkpoint");
  session.close("continued", "checkpoint-1");
  expect(events.at(-1)).toMatchObject({ status: "continued", tokens: 2, toolCalls: 1, artifacts: 1 });
  expect(JSON.stringify(events)).not.toContain("secret");
  expect(() => session.close("completed")).toThrow();
  await expect(review(session, "task", signal)).rejects.toThrow("closed");

  const next = fixture(review, composition, session.run);
  expect(next.session.run).not.toBe(session.run);
  expect(next.events[0]).toMatchObject({ ...options.pin, previous: session.run });
  expect((await review(next.session, "retry", signal)).status).toBe("completed");
  next.session.close("completed");
});

test("pin, slot and contract mismatches fail before side effects, invalid output never reaches the gate", async () => {
  let executed = 0;
  let gated = 0;
  const invalid = {
    ...call,
    input: (v: unknown): v is string => typeof v === "string" && !!v,
    result: (_: unknown): _ is boolean => false,
    async execute() { executed++; return { output: executed === 1 ? "invalid" : 0 }; },
    gate() { gated++; return false; },
  };
  const review = bindHarness("review", invalid);
  const { session, options, openSession } = fixture(review);
  expect(() => openSession({ ...options, pin: { ...options.pin, snapshot: "changed" } })).toThrow("pin");
  await expect(bindHarness("toString", call)(session, "task", signal)).rejects.toThrow("slot");
  for (const key of [...Object.keys(contract), "resources"]) {
    const mismatch = bindHarness("review", { ...invalid, contract: { ...contract, [key]: digest("changed") } });
    expect(() => bindGraph(composition, [mismatch])(options)).toThrow("Slot contract mismatch");
  }
  expect(await review(session, "", signal)).toMatchObject({ status: "failed", reason: "Invalid harness input." });
  expect(executed).toBe(0);
  expect(await review(session, "task", signal)).toMatchObject({ status: "failed", reason: "Invalid executor output." });
  expect(executed).toBe(1);
  expect(gated).toBe(0);
  expect(await review(session, "task", signal)).toMatchObject({ status: "failed", reason: "Invalid gate result." });
  expect(gated).toBe(1);
  session.close("failed");
});

test("only the pinned tool names can be charged, even if an executor changes its copy", async () => {
  const review = bindHarness("review", {
    ...call,
    async execute(harness, hooks) {
      harness.tools[0].name = "other";
      hooks.tool("other");
      return { output: 1 };
    },
  });
  const { session, events, options, openSession } = fixture(review);
  const value = structuredClone(composition);
  Object.defineProperty(value.bindings.review.tools[0], "execute", { value() {} });
  expect(() => openSession({ ...options, composition: value })).toThrow("JSON");
  expect(await review(session, "task", signal)).toMatchObject({ status: "failed", reason: "Undeclared tool." });
  session.close("failed");
  expect(events.at(-1)?.toolCalls).toBe(0);
});

test("turns keep only measured counts and budget spend independently of context occupancy", async () => {
  const counts = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };
  const review = bindHarness("review", {
    ...call,
    async execute(_, hooks, _input, breakdown?: typeof counts) {
      const context = { used: 8, size: 100, detail: "secret" };
      hooks.turn(10, breakdown, breakdown ? context : { used: 1, size: 0 });
      return { output: 1 };
    },
  });
  const { session, events } = fixture(review);
  for (const bad of [{ input: -1 }, { output: 0.5 }, { cacheRead: NaN }, { cacheWrite: 2 ** 53 }, { input: undefined }]) {
    expect(await review(session, "task", signal, Object.assign({}, counts, bad))).toMatchObject({
      status: "failed", reason: "Invalid token usage.",
    });
  }
  const usage = { ...counts, detail: "secret" };
  await review(session, "task", signal, usage);
  usage.input = 0;
  await review(session, "task", signal, undefined);
  session.close("completed");
  const turns = events.filter(e => e.type === "turn");
  expect(turns).toHaveLength(2);
  expect(turns[0].breakdown).toEqual(counts);
  expect(turns[0]).toMatchObject({ contextUsed: 8, contextSize: 100 });
  expect(JSON.stringify(turns)).not.toContain("secret");
  expect(turns[1]).not.toHaveProperty("contextUsed");
  expect(turns[1]).not.toHaveProperty("contextSize");
  expect(turns[1]).not.toHaveProperty("breakdown");
  expect(events.at(-1)?.tokens).toBe(20);
});

test("a pinned token limit can exclude cache reads while tracing the full traffic", async () => {
  const review = bindHarness("review", {
    ...call,
    async execute(_, hooks, _input, extra: (hooks: Hooks) => void) {
      for (let i = 0; i < 2; i++) hooks.turn(105, { input: 2, output: 1, cacheWrite: 2, cacheRead: 100 });
      extra(hooks);
      return { output: 1 };
    },
  });
  const legacy = fixture(review);
  expect((await review(legacy.session, "task", signal, () => {})).status).toBe("exhausted");
  legacy.session.close("exhausted");
  expect(legacy.events.at(-2)).not.toHaveProperty("budgetTokens");

  const value = structuredClone(composition);
  value.bindings.review.limits.tokenAccounting = "exclude-cache-reads";
  const { session, events } = fixture(review, value);
  expect((await review(session, "task", signal, () => {})).status).toBe("completed");
  expect(events.filter(e => e.type === "turn").map(e => e.tokens)).toEqual([105, 105]);
  expect(events.at(-1)).toMatchObject({ type: "harness.end", tokens: 210, budgetTokens: 10 });

  for (const usage of [undefined, { input: 1, output: 0, cacheWrite: 0, cacheRead: 1 }]) {
    expect(await review(session, "task", signal, h => h.turn(1, usage))).toMatchObject({
      status: "exhausted", reason: "Token budget exhausted.",
    });
    expect(events.at(-1)).toMatchObject({ tokens: 211, budgetTokens: 11 });
  }
  expect(await review(session, "task", signal, h => { h.tool("check"); h.tool("check"); })).toMatchObject({
    status: "exhausted", reason: "Tool budget exhausted.",
  });
  session.close("completed");
  expect(events.at(-1)).toMatchObject({ type: "run.end", tokens: 4 * 210 + 2, toolCalls: 1 });
});

test("cancellation, executor failures and swallowed hook errors never turn into a domain result", async () => {
  const review = bindHarness("review", {
    ...call,
    async execute(_, hooks, _input, overrun: ((h: Hooks) => void) | undefined) {
      if (!overrun) throw new Error("secret exception");
      expect(() => overrun(hooks)).toThrow();
      expect(hooks.signal.aborted).toBe(true);
      return { output: 10 };
    },
  });
  const { session, events } = fixture(review);
  const cancelled = await review(session, "task", AbortSignal.abort(), undefined);
  expect(cancelled.status).toBe("cancelled");
  expect(cancelled).not.toHaveProperty("value");
  const failed = await review(session, "task", signal, undefined);
  expect(failed.status).toBe("failed");
  expect(failed).not.toHaveProperty("value");
  for (const overrun of [
    (h: Hooks) => h.turn(11),
    (h: Hooks) => { h.tool("check"); h.tool("check"); },
    (h: Hooks) => { h.artifact("one"); h.artifact("two"); },
  ]) {
    const receipt = await review(session, "task", signal, overrun);
    expect(receipt.status).toBe("exhausted");
    expect(receipt).not.toHaveProperty("value");
  }
  expect(session.signal.aborted).toBe(true);
  session.close("failed");
  expect(events.at(-1)).toMatchObject({ status: "exhausted", tokens: 11, toolCalls: 1, artifacts: 1 });
  expect(events.some(e => e.type === "gate")).toBe(false);
  expect(JSON.stringify(events)).not.toContain("secret");
});

test("wall deadline aborts the provider and waits for cleanup before close", async () => {
  const value = structuredClone(composition);
  value.bindings.review.limits.wallMs = 10;
  let cleaned = false;
  const review = bindHarness("review", {
    ...call,
    async execute(_, { signal }) {
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve()));
      cleaned = true;
      return { output: 1 };
    },
  });
  const { session } = fixture(review, value);
  const pending = review(session, "task", signal);
  expect(() => session.close("completed")).toThrow("busy");
  expect((await pending).status).toBe("exhausted");
  expect(cleaned).toBe(true);
  session.close("exhausted");
});

test.each(["execute", "gate", "result"])("a stalled %s cannot publish a result or keep the session busy", async stage => {
  const value = structuredClone(composition);
  value.bindings.review.limits.wallMs = 20;
  const late = Promise.withResolvers<boolean>();
  let observed: AbortSignal | undefined;
  const review = bindHarness("review", {
    ...call,
    async execute(_, hooks) {
      observed = hooks.signal;
      if (stage === "execute") await late.promise;
      return { output: 1 };
    },
    gate(_, _ids, _input, signal) {
      expect(signal).toBe(observed!);
      return stage === "gate" ? late.promise : true;
    },
    result(value): value is boolean {
      Bun.sleepSync(30);
      return typeof value === "boolean";
    },
  });
  const { session, events } = fixture(review, value);
  const receipt = await review(session, "task", signal);
  expect(receipt.status).toBe("exhausted");
  expect(observed?.aborted).toBe(true);
  expect(events.at(-1)).toMatchObject({ type: "harness.end", stage, status: "exhausted" });
  expect(events.at(-1)).not.toHaveProperty("result");
  session.close("exhausted");
  late.resolve(true);
  await Bun.sleep(0);
  expect(events.at(-1)?.type).toBe("run.end");
}, 1000);

test("native XState eventless transitions respect the limit and reject through the actor", async () => {
  const { session, events } = fixture(bindHarness("review", call));
  const machine = createMachine({
    id: "graph", initial: "idle",
    states: {
      idle: { on: { "*": "routing" } },
      routing: { always: "done" },
      done: { type: "final" },
    },
  });
  const actor = createActor(machine, { inspect: inspectSession(() => session) });
  const done = toPromise(actor);
  actor.start();
  actor.send({ type: "secret event name", value: "secret payload" });
  await expect(done).rejects.toThrow("Transition budget");
  expect(events.filter(e => e.type === "transition")).toEqual([
    expect.objectContaining({ from: "graph.idle", to: "graph.routing", event: "*" }),
  ]);
  expect(JSON.stringify(events)).not.toContain("secret");
  session.close("failed");
  expect(events.at(-1)).toMatchObject({ status: "exhausted", transitions: 1 });
});

test("parallel tools and a gate retain distinct redacted outcomes within one invocation", async () => {
  const value = structuredClone(composition);
  value.bindings.review.limits.toolCalls = 2;
  const review = bindHarness("review", {
    ...call,
    async execute(_, hooks) {
      const model = hooks.model("secret request");
      hooks.turn(2);
      model("completed", "secret response");
      const a = hooks.tool("check", { id: "private A" });
      const b = hooks.tool("check", { id: "private B" });
      b("failed");
      a("completed", "secret result");
      a("failed");
      return { output: 1 };
    },
  });
  const { session, events } = fixture(review, value);
  const receipt = await review(session, "task", signal);
  session.close(receipt.status);
  const starts = events.filter(e => e.type === "call.start");
  const ends = events.filter(e => e.type === "call.end");
  expect(starts.map(e => e.kind)).toEqual(["model", "tool", "tool", "gate"]);
  expect(starts.every(e => e.invocation === receipt.invocation && e.run === session.run)).toBe(true);
  expect(new Set(starts.map(e => e.call)).size).toBe(4);
  expect(events.find(e => e.type === "turn")?.call).toBe(starts[0].call);
  expect(ends.map(e => e.call)).toEqual([starts[0].call, starts[2].call, starts[1].call, starts[3].call]);
  expect(ends.map(e => e.status)).toEqual(["completed", "failed", "completed", "completed"]);
  expect(starts[1].request).toBe(digest({ id: "private A" }));
  expect(ends[2].response).toBe(digest("secret result"));
  expect(ends[3].response).toBe(digest(false));
  expect(JSON.stringify(events)).not.toMatch(/secret|private/);
});

test("cancellation closes an outstanding model once and discards late output", async () => {
  const cancel = new AbortController();
  const release = Promise.withResolvers<void>();
  const review = bindHarness("review", {
    ...call,
    async execute(_, hooks) {
      const finish = hooks.model();
      cancel.abort();
      await release.promise;
      finish("completed", "late");
      return { output: 1 };
    },
  });
  const { session, events } = fixture(review);
  const receipt = await review(session, "task", cancel.signal);
  expect(receipt.status).toBe("cancelled");
  session.close("cancelled");
  release.resolve();
  await Bun.sleep(0);
  expect(events.slice(-3).map(e => [e.type, e.status])).toEqual([
    ["call.end", "cancelled"], ["harness.end", "cancelled"], ["run.end", "cancelled"],
  ]);
  expect(events.at(-3)).not.toHaveProperty("response");
});

test("cache affinity uses the validated process snapshot even if the caller mutates the pin", async () => {
  const value = structuredClone(composition);
  value.bindings.review.promptCache = "process";
  const keys: (string | undefined)[] = [];
  const review = bindHarness("review", {
    ...call,
    async execute(_, hooks) {
      keys.push(hooks.promptCacheKey);
      return { output: 1 };
    },
  });
  const { session, options } = fixture(review, value);
  const key = options.pin.snapshot.slice(7);
  options.pin.snapshot = digest("another effort");
  await review(session, "task", signal);
  session.close("completed");
  expect(keys).toEqual([key]);
});
