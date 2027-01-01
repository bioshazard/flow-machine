import { expect, test } from "bun:test";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage as reply, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { compile } from "@earendil-works/pi-schema";
import { createPi } from "../lib/index.ts";
import {
  compositionId, digest, executionLifetime, harnessId, loadSkillTool, memoryRegistry, systemPrompt, type Composition,
} from "../lib/runshape/core/index.ts";
import type { Trace } from "../lib/runshape/sdk/index.ts";
import { piExecutor, toolDefinitions } from "./adapters/pi.ts";
import type { Executor } from "./application/ports.ts";
import { open, workflowModel } from "./compose.ts";
import { inputs, schemas, type Job, type Output } from "./domain/contracts.ts";
import { entrySkill, profile, profiles, type Profile } from "./recipes.ts";
import { budgetProfile, install, pinnedBudget, release } from "./release.ts";
import { project, spec, tickets } from "./test/subscriptions.ts";

const modelSizes = { large: "oracle-test", medium: "medium-test", small: "small-test" };
const approved = { revision: "revision", build: true } as const;

function changed(a: Composition, b: Composition) {
  expect(digest(a.graph)).toBe(digest(b.graph));
  expect(compositionId(a)).not.toBe(compositionId(b));
  return Object.keys(a.bindings).filter(slot => harnessId(a.bindings[slot]) !== harnessId(b.bindings[slot]));
}

test("the graph pins build and research lifetimes independently of their harnesses", () => {
  const host = release("local", toolDefinitions);
  const registry = memoryRegistry();
  const id = registry.publish(host, "test");
  const saved = registry.load(id);
  expect(executionLifetime(saved.graph, "build")).toBe("background");
  expect(executionLifetime(saved.graph, "research")).toBe("background");
  expect(executionLifetime(saved.graph, "grill")).toBe("foreground");
  const variant = structuredClone(saved);
  variant.graph.execution!.build = "foreground";
  expect(compositionId(variant)).not.toBe(id);
  expect(digest(variant.bindings)).toBe(digest(host.bindings));
  expect(() => install(host, variant, async () => {})).toThrow("execution lifetimes");
  delete variant.graph.execution;
  expect(executionLifetime(variant.graph, "build")).toBe("foreground");
  expect(() => install(host, variant, async () => {})).toThrow("execution lifetimes");
});

test("composition validation rejects invalid step names and lifetimes", () => {
  const host = release("local", toolDefinitions);
  const invalid: unknown[] = [{ build: "sometimes" }, { " ": "background" }, [], null];
  for (const execution of invalid) {
    const graph = { ...host.graph, execution } as Composition["graph"];
    expect(() => compositionId({ ...host, graph })).toThrow();
  }
});

test("planning continuity is versioned across both the small and sliced routes", () => {
  const continuous = release("local", toolDefinitions);
  const projected = release("local", toolDefinitions, { planning: "projected" });
  expect(changed(continuous, projected)).toEqual(["plan", "grill", "interview", "spec", "slice", "smallBuild"]);
  for (const slot of ["plan", "grill", "interview", "spec", "slice", "smallBuild"]) {
    expect(continuous.bindings[slot].context).toBe("session");
    expect(projected.bindings[slot].context).toBe("fresh");
  }
  expect(continuous.bindings.implement.context).toBe("fresh");
  const execute = async () => { throw new Error("No invocations during install."); };
  for (const slot of ["plan", "grill", "spec", "smallBuild"]) {
    projected.bindings[slot].context = "session";
    expect(() => install(continuous, projected, execute)).toThrow("planning context");
    projected.bindings[slot].context = "fresh";
  }
  projected.bindings.scout.context = "session";
  expect(() => install(continuous, projected, execute)).toThrow("context inheritance");
});

test("planning and fresh scouts share one cache policy independent of ticket workers", () => {
  for (const profile of ["reference", "keyed"] as const) {
    const original = release("local", toolDefinitions, { profile });
    const plain = release("local", toolDefinitions, { profile, planningCache: "default" });
    const keyed = release("local", toolDefinitions, { profile, planningCache: "process" });
    expect(compositionId(original)).toBe(compositionId(keyed));
    expect(original.bindings.scout.context).toBe("fresh");
    for (const [key, binding] of Object.entries(plain.bindings)) {
      if (binding.context === "fresh" && key !== "scout" && key !== "implement") {
        expect(binding.promptCache).toBe(profile === "keyed" ? "process" : undefined);
      }
    }
    const slots = changed(plain, keyed);
    expect(slots).toEqual(["plan", "grill", "scout", "interview", "spec", "slice", "smallBuild"]);
    for (const slot of slots) {
      expect(plain.bindings[slot].promptCache).toBeUndefined();
      expect(keyed.bindings[slot]).toEqual({ ...plain.bindings[slot], promptCache: "process" });
    }
  }
});

test("only the fresh implementation binding gets a larger budget and independent process affinity", () => {
  for (const profile of ["reference", "keyed"] as const) {
    const keyed = release("local", toolDefinitions, { profile, planningCache: "default" });
    const plain = release("local", toolDefinitions, { profile, planningCache: "default", implementCache: "default" });
    expect(changed(plain, keyed)).toEqual(["implement"]);
    expect(plain.bindings.implement.promptCache).toBeUndefined();
    expect(keyed.bindings.implement).toEqual({ ...plain.bindings.implement, promptCache: "process" });
    expect(keyed.bindings.implement.context).toBe("fresh");
    for (const [key, binding] of Object.entries(keyed.bindings)) {
      expect(binding.limits.tokens).toBe(key === "implement" ? 1_500_000 : 600_000);
    }
  }
});

test("budget profiles pin every harness without granting new tools or changing prompts", () => {
  const standard = release("local", toolDefinitions);
  const generous = release("local", toolDefinitions, { budget: "generous" });
  expect(() => budgetProfile("unlimited")).toThrow("standard or generous");
  expect(pinnedBudget(standard)).toEqual({ name: "standard", implementationWorkers: 2 });
  expect(pinnedBudget(generous)).toEqual({ name: "generous", implementationWorkers: 4 });
  expect(standard.limits.wallMs).toBe(3_600_000);
  expect(generous.limits.wallMs).toBe(14_400_000);
  expect(changed(standard, generous)).toEqual(Object.keys(standard.bindings));
  for (const [key, binding] of Object.entries(standard.bindings)) {
    expect(binding.limits.tokenAccounting).toBe("exclude-cache-reads");
    expect(generous.bindings[key]).toEqual({ ...binding,
      limits: { wallMs: 3_600_000, tokens: 10_000_000, tokenAccounting: "exclude-cache-reads", toolCalls: binding.tools.length ? 400 : 0 } });
  }
  generous.bindings.implement.limits.toolCalls++;
  expect(() => install(standard, generous, async () => {})).toThrow("budget");
});

test("reopening under either default keeps the original worker allowance", async () => {
  const standard = release("local", toolDefinitions);
  const generous = release("local", toolDefinitions, { budget: "generous" });
  for (const [host, composition] of [[standard, generous], [generous, standard]]) {
    const registry = memoryRegistry();
    const pin = registry.start("build", { composition: registry.publish(composition, "test") });
    const runtime = install(host, composition, async (_job, _prompt, _model, _cwd, _signal, hooks, policy) => {
      expect(policy?.limits).toEqual(composition.bindings.implement.limits);
      for (let i = 0; i < 81; i++) hooks.tool("read")("completed");
      hooks.turn(1_500_001);
      return { kind: "candidate", text: "Done" };
    });
    const session = runtime.session({ pin, composition, modelSizes, emit() {} });
    try {
      const result = runtime.invoker(session, session.signal)({ slot: "implement", spec, ticket: tickets[0], parent: "base", approved });
      if (composition === generous) await expect(result).resolves.toMatchObject({ kind: "candidate" });
      else await expect(result).rejects.toThrow("Tool budget exhausted");
    } finally { session.close("completed"); }
  }
});

test("the same PStack usage fits the new worker allowance while the original accounting still exhausts", async () => {
  const host = release("local", toolDefinitions, { budget: "generous" });
  const previous = structuredClone(host);
  delete previous.bindings.implement.limits.tokenAccounting;
  for (const [composition, extraToken] of [[host, false], [host, true], [previous, false]] as const) {
    const registry = memoryRegistry();
    const pin = registry.start("build", { composition: registry.publish(composition, "test") });
    const runtime = install(host, composition, async (_job, _prompt, _model, _cwd, _signal, hooks) => {
      expect(hooks.promptCacheKey).toBe(pin.snapshot.slice(7));
      // Aggregate usage across 87 calls, followed by an optional fresh overrun.
      hooks.turn(10_095_827, { input: 133_211, output: 23_652, cacheWrite: 0, cacheRead: 9_938_964 });
      if (extraToken) hooks.turn(10_000_001 - 156_863);
      return { kind: "candidate", text: "Done" };
    });
    const session = runtime.session({ pin, composition, modelSizes, emit() {} });
    try {
      const job = { slot: "implement", spec, ticket: tickets[0], parent: "base", approved } as const;
      const result = runtime.invoker(session, session.signal)(job);
      if (composition === host && !extraToken) await expect(result).resolves.toMatchObject({ kind: "candidate" });
      else await expect(result).rejects.toThrow(/Token budget exhausted.*clean checkout/);
    } finally { session.close("completed"); }
  }
});

test("Pi keeps the process key through a worker tool loop and starts the next ticket fresh", async () => {
  using p = project();
  const cwd = join(p.dir, "work");
  p.git("worktree", "add", "--quiet", "--detach", cwd, p.base);
  const provider = createFauxCore({});
  const done = () => reply(JSON.stringify({ kind: "candidate", text: "Done" }));
  provider.setResponses([reply(fauxToolCall("read", { path: "subscription.js" }), { stopReason: "toolUse" }), done(), done()]);
  const composition = release("local", toolDefinitions);
  const registry = memoryRegistry();
  const pin = registry.start("tickets", { composition: registry.publish(composition, "test") });
  const requests: string[][] = [];
  const pi = createPi({ ...provider.getModel(), provider: "openai-codex" }, (model, context, options) => {
    expect(options?.sessionId).toBe(pin.snapshot.slice(7));
    expect(options?.transport).toBe("websocket");
    requests.push(context.messages.map(m => m.role));
    return provider.streamSimple(model, context, options);
  });
  const execute = piExecutor(p.repo, async () => pi);
  const runtime = install(composition, composition, execute);
  const session = runtime.session({ pin, composition, modelSizes, emit() {} });
  try {
    const invoke = runtime.invoker(session, session.signal);
    for (const ticket of tickets) {
      await invoke({ slot: "implement", spec, ticket, parent: p.base, approved }, { cwd, planning: { history: "private interview" } });
    }
  } finally { session.close("completed"); execute.close(); }
  expect(requests).toEqual([
    ["system", "user"], ["system", "user", "assistant", "toolResult"], ["system", "user"],
  ]);
});

test("only a small, uncorrected build can continue the interview under its pinned policy", async () => {
  const host = release("local", toolDefinitions);
  const job = { slot: "implement", spec, ticket: tickets[0], parent: "base", approved } as const;
  const small = { ...job, conversation: [{ role: "user" as const, text: "Build this." }] };
  const planning = { history: "interview", stage() {} };
  for (const mode of ["continuous", "projected"] as const) {
    const composition = release("local", toolDefinitions, { planning: mode, sizes: { implement: "small" }, reasoning: { implement: "low" } });
    const { implement, interview, smallBuild } = composition.bindings;
    expect(smallBuild).toEqual({ ...implement, context: interview.context, promptCache: interview.promptCache,
      limits: { ...implement.limits, tokens: 600_000 } });
    const registry = memoryRegistry();
    const pin = registry.start(mode, { composition: registry.publish(composition, "test") });
    const trace: Trace[] = [];
    const exchanges: unknown[] = [];
    const runtime = install(host, composition, async (input, _prompt, model, _cwd, _signal, _hooks, policy) => {
      expect(input.slot).toBe("implement");
      expect(model).toBe("small-test");
      expect(policy?.reasoning).toBe("low");
      exchanges.push(policy?.planning);
      return { kind: "candidate", text: "Done" };
    });
    const session = runtime.session({ pin, composition, modelSizes, emit(event) { trace.push(event); } });
    const invoke = runtime.invoker(session, session.signal);
    const empty = { stage() {} };
    try {
      await invoke(small, { planning });
      await invoke(small, { planning: empty });
      await invoke(small);
      await invoke(job, { planning });
      await invoke({ ...small, correction: "required" }, { planning });
      await invoke({ ...small, recovery: { kind: "check", diagnostic: "Failed" }, tickets }, { planning });
      await invoke({ ...small, recovery: { kind: "merge", diagnostic: "Conflict", candidate: "patch", base: "a" }, tickets }, { planning });
    } finally { session.close("completed"); }
    expect(trace.filter(e => e.type === "harness.start").map(e => e.slot)).toEqual([
      "smallBuild", "smallBuild", "implement", "implement", "implement", "implement", "implement",
    ]);
    expect(exchanges.slice(0, 2)).toEqual(mode === "continuous" ? [planning, empty] : [undefined, undefined]);
    expect(exchanges.slice(2).every(exchange => exchange === undefined)).toBe(true);
  }
});

test("one executable graph can run independently versioned prompt, context and effort changes", () => {
  const reference = release("local", toolDefinitions, { profile: "reference" });
  const snapshot = release("local", toolDefinitions, { profile: "snapshot" });
  const focused = release("local", toolDefinitions, { profile: "focused" });
  const paired = release("local", toolDefinitions, { profile: "paired" });
  expect(changed(reference, snapshot)).toEqual(["scout", "spec", "implement", "smallBuild"]);
  expect(changed(snapshot, focused)).toEqual(["implement", "smallBuild"]);
  expect(changed(focused, paired)).toEqual(["implement", "smallBuild"]);
  for (const slot of ["specReview", "standardsReview"] as const) {
    const tuned = release("local", toolDefinitions, { profile: "paired", reasoning: { [slot]: "low" } });
    expect(changed(paired, tuned)).toEqual([slot]);
  }
  expect(() => profile("unknown")).toThrow();
});

test("a workflow pins requested sizes and each effort remembers its consumer's models", async () => {
  using p = project();
  const defaults = release("local", toolDefinitions);
  const recipe = { sizes: { interview: "medium", slice: "small" } } as const;
  expect(changed(defaults, release("local", toolDefinitions, recipe))).toEqual(["interview", "slice"]);
  const calls: string[] = [];
  const executor: Executor = async (job, _prompt, id) => {
    calls.push(job.slot + " " + id);
    if (job.slot === "interview") return { kind: "spec", text: "Draft the spec" };
    if (job.slot === "spec") return spec;
    if (job.slot === "slice") return { tickets };
    throw new Error("Unexpected job");
  };
  const options = {
    repo: p.repo, dir: p.dir, id: "shop", check: ["true"], executor,
  };
  const ask = { type: "say", text: "Plan cancellation." } as const;
  async function draftTickets(app: ReturnType<typeof open>) {
    const draft = await app.turn(ask);
    await app.turn({ type: "confirmTesting", id: draft.testingId! });
  }
  expect(() => open({ ...options, modelSizes: { ...modelSizes, medium: "" } })).toThrow("modelSizes.medium");
  const first = open({ ...options, tuning: recipe, modelSizes });
  await draftTickets(first);
  const pin = first.composition;
  first.close();
  const other = { large: "zai/glm-5.4", medium: "zai/glm-5.3", small: "zai/glm-5.3-flash" };
  const restored = open({ ...options, resume: true, modelSizes: other });
  expect(restored.composition).toBe(pin);
  await draftTickets(restored);
  const run = ["interview medium-test", "spec oracle-test", "slice small-test"];
  expect(calls.splice(0)).toEqual([...run, ...run]);
  restored.setModel("override");
  await draftTickets(restored);
  expect(calls.splice(0)).toEqual(["interview override", "spec override", "slice override"]);
  restored.setModel(workflowModel);
  await draftTickets(restored);
  expect(calls.splice(0)).toEqual(run);
  restored.close();
  const next = open({ ...options, id: "other", modelSizes: other, tuning: recipe });
  expect(next.composition).toBe(pin);
  await draftTickets(next);
  expect(calls).toEqual(["interview zai/glm-5.3", "spec zai/glm-5.4", "slice zai/glm-5.3-flash"]);
  next.close();
});

test("intake pins the routing excerpts and delegates project facts to the scout", () => {
  const { bindings } = release("local", toolDefinitions);
  const { interview } = bindings;
  const routing = interview.skills[0];
  expect(routing).toContain("multi-session build");
  expect(routing).toContain("already agent-ready");
  expect(routing).toContain("When the map clears");
  expect(routing).not.toContain("## Codebase health");
  expect(() => entrySkill("Updated skill")).toThrow("pinned skill");
  expect(interview.tools.map(t => t.name)).toEqual(["scout_project", "read_prototype"]);
  expect(interview.delegates).toEqual(["scout"]);
  expect(bindings.implement.skills).not.toContain(routing);
  const valid = compile(schemas.interview).check;
  for (const kind of ["question", "explain", "present", "ticket", "small", "spec", "reslice", "wayfinder", "prototype-logic", "prototype-ui"]) {
    expect(valid({ kind, text: "Assignment" })).toBe(true);
  }
  expect(valid({ kind: "ready", text: "Assignment" })).toBe(false);
  expect(valid({ kind: "ticket", text: "" })).toBe(false);
  expect(valid({ kind: "small", text: "Assignment", build: true })).toBe(false);
});

test("each profile preserves grilling rounds within a single decision ticket", () => {
  for (const profile of Object.keys(profiles) as Profile[]) {
    const { bindings } = release("local", toolDefinitions, { profile });
    expect(bindings.scout).toMatchObject({ context: "fresh", model: { size: "medium" }, skills: [], delegates: [] });
    expect(bindings.scout.tools.map(t => t.name)).toEqual(["list", "read"]);
    expect(bindings.grill.instructions).toContain("use answer and record the agreed criteria");
    expect(bindings.grill.instructions).toContain("Keep drafting and review out of followUp and replan");
    for (const slot of ["interview", "plan", "grill"]) {
      const h = bindings[slot];
      expect(h.delegates).toEqual(["scout"]);
      expect(h.instructions).toContain("scout_project");
      const grilling = h.skillCatalog?.find(s => s.name === "grilling")?.body ?? systemPrompt(h);
      expect(grilling).toContain("Ask the whole frontier in one round");
      expect(h.instructions).not.toMatch(/ask one (consequential )?question|clarify one point|override the supplied skill/i);
    }
  }
});

test.each(["standard", "generous"] as const)("a %s spec reserves a tool-free draft at the same cached spend", async budget => {
  using p = project();
  const provider = createFauxCore({ models: [{ id: "faux-1", reasoning: true }] });
  const composition = release("local", toolDefinitions, { budget });
  const registry = memoryRegistry();
  const pin = registry.start("large-spec", { composition: registry.publish(composition, "test") });
  const trace: Trace[] = [];
  const pi = createPi({ ...provider.getModel(), provider: "openai-codex" }, provider.streamSimple);
  const execute = piExecutor(p.repo, async () => pi);
  const runtime = install(composition, composition, execute);
  const session = runtime.session({ pin, composition, modelSizes, emit(event) { trace.push(event); } });
  provider.setResponses(Array.from({ length: 8 }, () => ({ messages }) => getCurrentTools(messages).length
    ? reply(fauxToolCall("read", { path: "subscription.js" }), { stopReason: "toolUse" })
    : reply(JSON.stringify(spec))));
  try {
    const agreement = "Keep access until renewal. ".repeat(12_000);
    const conversation = [{ role: "user" as const, text: "Plan cancellation." }];
    expect(await runtime.invoker(session, session.signal)({ slot: "spec", conversation, agreement })).toEqual(spec);
  } finally { session.close("completed"); execute.close(); }
  const turns = trace.filter(e => e.type === "turn");
  const spent = (count: number) => turns.slice(0, count).reduce((total, t) => total + Number(t.tokens), 0);
  expect(Number((turns[1].breakdown as { cacheRead: number }).cacheRead)).toBeGreaterThan(75_000);
  expect(spent(-2)).toBeLessThan(300_000);
  expect(spent(-1)).toBeGreaterThanOrEqual(300_000);
  expect(spent(turns.length)).toBeLessThan(600_000);
});

test("the planner can zoom a ticket and delegate a question without passing its map or authority", async () => {
  const host = release("local", toolDefinitions);
  const composition = release("local", toolDefinitions, { sizes: { scout: "small" } });
  expect(changed(host, composition)).toEqual(["scout"]);
  const registry = memoryRegistry();
  const pin = registry.start("planning", { composition: registry.publish(composition, "test") });
  const trace: Trace[] = [];
  const ticket = { id: "A", title: "Renewal", kind: "grilling" as const, blockedBy: [] };
  const read = () => ({ question: { ...ticket, question: "How long to keep access?" } });
  const job: Job = { slot: "plan", destination: "Cancellation", notes: "", questions: [ticket], decisions: [], fog: [], conversation: [] };
  const question = "Where is renewal handled?";
  const finding: Output<"scout"> = { kind: "found", text: "See billing.ts.", unresolved: [] };
  const runtime = install(host, composition, async (input, _prompt, model, cwd, signal, hooks, policy) => {
    if (input.slot === "scout") {
      expect(input).toEqual({ slot: "scout", question });
      expect(cwd).toBeUndefined();
      expect(policy).toStrictEqual({ project: false, reasoning: undefined, limits: composition.bindings.scout.limits });
      hooks.turn(10);
      return finding;
    }
    if (input.slot !== "plan") throw new Error("Unexpected job");
    expect(policy?.readPlanningTicket?.("A")).toEqual(read());
    expect(await policy!.scout!(question, signal)).toEqual(finding);
    return { kind: "clarify", text: "For how long?", destination: "", notes: "", questions: [], reopen: [], fog: [] };
  });
  const session = runtime.session({ pin, composition, modelSizes, emit(event) { trace.push(event); } });
  const invoke = runtime.invoker(session, session.signal);
  try {
    await invoke(job, { cwd: "/parent", readPlanningTicket: read });
    await invoke({ ...job, priorAgreement: "Keep paid access." }, { readPlanningTicket: read });
  } finally { session.close("completed"); }
  expect(trace.filter(e => e.type === "harness.start").map(e => [e.slot, e.model])).toEqual([
    ["plan", "oracle-test"], ["scout", "small-test"], ["plan", "oracle-test"], ["scout", "small-test"],
  ]);
  expect(trace.at(-1)).toMatchObject({ type: "run.end", tokens: 20 });
});

test("one source admits one scout at a time and skips cancelled requests", async () => {
  const web = { id: "web", description: "Reference", async read() { return "reference"; } };
  const composition = release("local", slot => toolDefinitions(slot, [web]));
  const registry = memoryRegistry();
  const pin = registry.start("interview", { composition: registry.publish(composition, "test") });
  const started: string[] = [];
  const reports: Output<"scout">[] = [];
  const runtime = install(composition, composition, async (job, _prompt, _model, _cwd, signal, _hooks, policy) => {
    if (job.slot === "scout") {
      started.push(job.question);
      if (job.question === "First") throw new Error("Offline");
      return { kind: "found", text: job.question, unresolved: [] };
    }
    const cancel = new AbortController();
    const first = policy!.scout!("First", signal, "web");
    const second = policy!.scout!("Second", cancel.signal, "web");
    const third = policy!.scout!("Third", signal, "web");
    cancel.abort();
    const outcomes = await Promise.allSettled([first, second, third]);
    expect(outcomes.map(x => x.status)).toEqual(["rejected", "rejected", "fulfilled"]);
    return { kind: "question", text: "Who can cancel?", testing: [], notes: [] };
  });
  const session = runtime.session({ pin, composition, modelSizes, emit() {} });
  try {
    await runtime.invoker(session, session.signal)({ slot: "interview", conversation: [{ role: "user", text: "Cancel" }] },
      { onSource: report => reports.push(report) });
    expect(started).toEqual(["First", "Third"]);
    expect(reports).toEqual([{ kind: "found", text: "Third", unresolved: [] }]);
  } finally { session.close("completed"); }
});

test("the scout gate admits partial evidence and only saves it with open questions", async () => {
  const web = { id: "web", description: "Reference", async read() { return "reference"; } };
  const composition = release("local", slot => toolDefinitions(slot, [web]));
  const registry = memoryRegistry();
  const pin = registry.start("interview", { composition: registry.publish(composition, "test") });
  const partial: Output<"scout"> = { kind: "partial", text: "Refunds are available.", unresolved: ["Who approves them?"] };
  const blocked: Output<"scout"> = { kind: "blocked", text: "Permission denied.", unresolved: [] };
  const reports: Output<"scout">[] = [];
  const runtime = install(composition, composition, async (job, _prompt, _model, _cwd, signal, _hooks, policy) => {
    if (job.slot === "scout") {
      if (job.question === "Invalid") return { ...partial, unresolved: [] };
      return job.question === "Policy" ? partial : blocked;
    }
    const scout = policy!.scout!;
    await expect(scout("Invalid", signal, "web")).rejects.toThrow("questions still open");
    expect(await scout("Policy", signal, "web")).toEqual(partial);
    expect(await scout("Owner", signal, "web")).toEqual(blocked);
    return { kind: "question", text: partial.unresolved[0] };
  });
  const session = runtime.session({ pin, composition, modelSizes, emit() {} });
  try {
    await runtime.invoker(session, session.signal)({ slot: "interview", conversation: [{ role: "user", text: "Refunds" }] },
      { onSource: report => reports.push(report) });
    expect(reports).toEqual([partial]);
  } finally { session.close("completed"); }
});

test("the scout stops with either the parent invocation or the tool call", async () => {
  const composition = release("local", toolDefinitions);
  const registry = memoryRegistry();
  const pin = registry.start("interview", { composition: registry.publish(composition, "test") });
  for (const cancel of ["parent", "tool"]) {
    const parent = new AbortController();
    const tool = new AbortController();
    const statuses: string[] = [];
    let child: AbortSignal | undefined;
    const runtime = install(composition, composition, async (job, _prompt, _model, _cwd, signal, _hooks, policy) => {
      if (job.slot === "interview") return policy!.scout!("Where is billing?", tool.signal);
      child = signal;
      (cancel === "parent" ? parent : tool).abort(new Error("Stopped " + cancel));
      return { kind: "found", text: "Late result", unresolved: [] };
    }, () => outcome => { statuses.push(outcome.status); });
    const session = runtime.session({ pin, composition, modelSizes, emit() {} });
    const invoke = runtime.invoker(session, parent.signal);
    try {
      await expect(invoke({ slot: "interview", conversation: [{ role: "user", text: "Cancel" }] })).rejects.toThrow("Stopped " + cancel);
      expect(child?.aborted).toBe(true);
      expect(statuses).toEqual(["cancelled"]);
    } finally { session.close("cancelled"); }
  }
});

test("live host tools change only the operator grants and cannot appear or disappear on resume", () => {
  const unused = async () => { throw new Error("Unexpected call"); };
  const host = { search: unused, call: unused };
  const plain = release("local", toolDefinitions);
  const connected = release("local", slot => toolDefinitions(slot, [], host));
  expect(changed(plain, connected).sort()).toEqual(["discuss", "grill", "interview"]);
  expect(connected.bindings.liveDiscuss).toMatchObject({
    context: "fresh", tools: [], delegates: [], skills: [], limits: { toolCalls: 0 },
    model: connected.bindings.discuss.model,
  });
  for (const slot of ["discuss", "grill", "interview"]) {
    const harness = connected.bindings[slot];
    expect(harness.tools.slice(-2).map(t => t.name)).toEqual(["search_host_tools", "call_host_tool"]);
    expect(harness.instructions).toContain("explicit request");
    expect(harness.limits.toolCalls).toBeGreaterThan(0);
  }
  expect(() => install(plain, connected, unused)).toThrow();
  expect(() => install(connected, plain, unused)).toThrow();
  expect(() => install(connected, connected, unused)).not.toThrow();
});

test("Bash is a distinct conversation grant and cannot be added or removed on reconnect", () => {
  const unused = async () => { throw new Error("Unexpected call"); };
  const shell = { run: unused, stop: unused, close: unused };
  const plain = release("local", toolDefinitions);
  const enabled = release("local", slot => toolDefinitions(slot, [], undefined, [], undefined, [], shell));
  expect(changed(plain, enabled).sort()).toEqual(["discuss", "grill", "interview"]);
  for (const slot of ["discuss", "grill", "interview"]) {
    const harness = enabled.bindings[slot];
    expect(harness.tools.slice(-2).map(tool => tool.name)).toEqual(["bash", "stop_bash"]);
    expect(harness.instructions).toContain("Use bash");
  }
  expect(enabled.bindings.liveDiscuss.tools).toEqual([]);
  expect(() => install(plain, enabled, unused)).toThrow();
  expect(() => install(enabled, plain, unused)).toThrow();
});

test("discussion gets only the supplied conversation and context, and cannot act outside the current situation", async () => {
  for (const profile of Object.keys(profiles) as Profile[]) {
    const { discuss } = release("local", toolDefinitions, { profile }).bindings;
    expect(discuss).toMatchObject({
      context: "fresh", projection: ["situation", "conversation", "context"], model: { size: "small" },
      skills: [], delegates: [], tools: [], limits: { toolCalls: 0 },
    });
    expect(discuss.skillCatalog).toBeUndefined();
  }
  const composition = release("local", toolDefinitions);
  const registry = memoryRegistry();
  const pin = registry.start("discussion", { composition: registry.publish(composition, "test") });
  const job: Job = { slot: "discuss", situation: "progress", context: "Waiting for the project check.",
    conversation: [{ role: "user", text: "What has been tested?" }] };
  const result: Output<"discuss"> = { kind: "explain", text: "No check has completed." };
  const runtime = install(composition, composition, async () => result);
  const session = runtime.session({ pin, composition, modelSizes, emit() {} });
  const invoke = runtime.invoker(session, session.signal);
  try {
    expect(await invoke(job)).toEqual(result);
    for (const [kind, situation] of [["answer", "clarification"], ["revise", "map"], ["leave", "prototype"]] as const) {
      result.kind = kind;
      await expect(invoke(job)).rejects.toThrow("Invalid discussion");
      await expect(invoke({ ...job, situation: "live" })).rejects.toThrow("Invalid discussion");
      expect(await invoke({ ...job, situation })).toEqual(result);
    }
    expect(compile(schemas.discuss).check({ ...result, build: true })).toBe(false);
  } finally { session.close("completed"); }
});

test("note authors get both pinned formats and read-only tools in every profile", () => {
  for (const profile of Object.keys(profiles) as Profile[]) {
    const { bindings } = release("local", toolDefinitions, { profile });
    for (const slot of ["interview", "grill"]) {
      const h = bindings[slot];
      const domain = h.skillCatalog?.find(s => s.name === "domain-modeling")?.body ?? systemPrompt(h);
      expect(domain).toContain("# GLOSSARY.md Format");
      expect(domain).toContain("# ADR Format");
      expect(h.tools.map(t => t.name)).toEqual(["scout_project", "read_prototype",
        ...(slot === "grill" ? ["read_planning_ticket"] : []), ...(h.skillCatalog ? ["load_skill"] : [])]);
    }
    for (const h of Object.values(bindings)) {
      expect(h.projection?.includes("approvedNotes")).toBe(h.instructions.includes("approvedNotes"));
    }
  }
});

test("only a substantive interview or a map answer can propose domain notes", async () => {
  const composition = release("local", toolDefinitions);
  const registry = memoryRegistry();
  const pin = registry.start("notes", { composition: registry.publish(composition, "test") });
  const notes = [{ kind: "term" as const, title: "Cancellation", context: "", body: "The decision to stop renewal." }];
  const conversation = [{ role: "user" as const, text: "Stop renewal." }];
  const interview: Job = { slot: "interview", conversation, plan: "approval" };
  const grill: Job = { slot: "grill", destination: "Cancellation", notes: "", prerequisites: [], conversation,
    question: { id: "access", kind: "grilling", title: "Access", question: "When does access end?", blockedBy: [] } };
  let result: Output<"interview"> | Output<"grill"> = { kind: "question", text: "When?", notes };
  const runtime = install(composition, composition, async () => result);
  const session = runtime.session({ pin, composition, modelSizes, emit() {} });
  const invoke = runtime.invoker(session, session.signal);
  try {
    expect(await invoke(interview)).toEqual(result);
    await expect(invoke({ ...interview, prototype: { kind: "logic", brief: "Try undo.", report: "Renewal resumes.",
      artifact: "demo", commit: "head" } })).rejects.toThrow("domain notes");
    for (const kind of ["present", "explain", "reslice"] as const) {
      result = { kind, text: "Your plan.", notes };
      await expect(invoke(interview)).rejects.toThrow("domain notes");
      result = { kind, text: "Your plan.", withdraw: [{ kind: "term", context: "", title: "Cancellation" }] };
      await expect(invoke({ ...interview, approvedNotes: notes })).rejects.toThrow("domain notes");
    }
    result = { kind: "question", text: "When?", withdraw: ["Cancellation"] };
    await expect(invoke(interview)).rejects.toThrow("No domain notes");
    expect(await invoke({ ...interview, approvedNotes: notes })).toEqual(result);
    for (const kind of ["ask", "pause", "exclude", "replan"] as const) {
      result = { kind, text: "When?", notes, followUp: [] };
      await expect(invoke(grill)).rejects.toThrow("domain notes");
    }
    result = { kind: "pause", text: "Waiting for Billing to confirm.", followUp: [] };
    expect(await invoke(grill)).toEqual(result);
    await expect(invoke({ ...grill, conversation: [] })).rejects.toThrow("human response");
    result = { ...result, followUp: ["Who can issue a refund?"] };
    await expect(invoke(grill)).rejects.toThrow("follow-up");
    result = { kind: "answer", text: "At expiry.", notes, followUp: [] };
    expect(await invoke(grill)).toEqual(result);
  } finally { session.close("completed"); }
});

test("the interviewer cannot explain a plan before one exists", async () => {
  using p = project();
  const effort = open({
    repo: p.repo, dir: p.dir, id: "intake", modelSizes, check: ["true"],
    executor: async () => ({ kind: "explain", text: "The plan is unchanged." }),
  });
  try {
    await expect(effort.turn({ type: "say", text: "Why?" })).rejects.toThrow("requires a proposed or saved plan");
  } finally { effort.close(); }
});

test("both implementation routes ask for an informed choice and keep capability failures separate", () => {
  const { implement, smallBuild } = release("local", toolDefinitions).bindings;
  for (const { instructions } of [implement, smallBuild]) {
    expect(instructions).toContain("investigate facts with granted tools");
    expect(instructions).toContain("yes accepts your recommendation");
    expect(instructions).toContain("what it would prove that the agreed tests miss");
    expect(instructions).toContain("no decision remains, return blocked");
  }
});

test("only implementations with both pinned reviewers can request the host's review", async () => {
  const host = release("local", toolDefinitions);
  for (const key of ["implement", "smallBuild"]) {
    const binding = host.bindings[key];
    expect(binding.delegates).toEqual(["specReview", "standardsReview"]);
    expect(binding.tools.map(t => t.name)).toContain("review_change");
    expect(binding.instructions).toContain("review_change");
  }
  const reviewChange = async () => ({
    head: "commit", revision: approved.revision,
    spec: { summary: "Met", findings: [], question: "" },
    standards: { summary: "Met", findings: [], observations: [] },
  });
  const job: Job = { slot: "implement", spec, ticket: tickets[0], parent: "base", approved };
  for (const delegates of [host.bindings.implement.delegates, ["specReview"], ["standardsReview"]]) {
    const composition = structuredClone(host);
    composition.bindings.implement.delegates = delegates;
    const registry = memoryRegistry();
    const pin = registry.start("build", { composition: registry.publish(composition, "test") });
    const runtime = install(composition, composition, async (_, _prompt, _model, _cwd, _signal, _hooks, policy) => {
      expect(policy?.reviewChange).toBe(delegates.length === 2 ? reviewChange : undefined);
      return { kind: "candidate", text: "Done" };
    });
    const session = runtime.session({ pin, composition, modelSizes, emit() {} });
    try {
      await runtime.invoker(session, session.signal)(job, { reviewChange });
    } finally { session.close("completed"); }
  }
});

test("reviewers can inspect pinned files and only spec review can look up decisions", () => {
  const { specReview, standardsReview } = release("local", toolDefinitions, { profile: "lazy" }).bindings;
  for (const review of [specReview, standardsReview]) {
    expect(review).toMatchObject({ context: "fresh", delegates: [] });
    expect(review.skillCatalog).toBeUndefined();
    expect(review.skills).toHaveLength(1);
    expect(review.instructions).toContain("Entries in deferredCommits record provenance only");
  }
  expect(standardsReview.tools.map(t => t.name)).toEqual(["read_review_file"]);
  expect(specReview.tools.map(t => t.name)).toEqual(["read_decision", "read_review_file"]);
  const common = ["base", "head", "diff", "focus", "verifiedCommits", "deferredCommits"];
  expect(specReview.projection).toEqual([...common, "spec", "tickets", "standaloneTicket", "checks", "approved", "clarifications", "evidence", "references", "approvedNotes", "decisions"]);
  expect(standardsReview.projection).toEqual([...common, "standards"]);
  expect(specReview.skills[0]).toContain("requirements the spec asked for that are missing or partial");
  expect(specReview.skills[0]).not.toContain("smell baseline");
  expect(specReview.instructions).toContain("requirementQuote");
  expect(specReview.instructions).toContain("standaloneTicket");
  expect(standardsReview.skills[0]).not.toContain("scope creep");
  expect(standardsReview.skills[0]).toContain("Mysterious Name");
  expect(standardsReview.skills[0]).toContain("Refused Bequest");
  expect(standardsReview.instructions).toContain("standardPath");
  expect(standardsReview.instructions).toContain("ruleQuote");
  expect(standardsReview.instructions).toContain("changed file and hunk");
  expect(standardsReview.instructions).toContain("explicitly adopts");
});

test("implementation and spec review require an explicit local build approval with a revision", () => {
  const evidence = { base: "base", head: "head", diff: "+x++", verifiedCommits: [{ id: "A", commit: "head" }] };
  for (const job of [
    { slot: "implement", spec, ticket: tickets[0], parent: "base" },
    { slot: "specReview", ...evidence, spec, tickets, checks: "passed" },
  ] as const) {
    const valid = compile(inputs[job.slot]).check;
    expect(valid({ ...job, approved })).toBe(true);
    expect(valid(job)).toBe(false);
    expect(valid({ ...job, approved: { ...approved, build: false } })).toBe(false);
    expect(valid({ ...job, approved: { ...approved, revision: "" } })).toBe(false);
  }
});

test("a pin from the combined review workflow needs its original executable", () => {
  const host = release("local", toolDefinitions);
  const saved = structuredClone(host);
  delete saved.bindings.specReview;
  expect(() => install(host, saved, async () => {})).toThrow("matching executable");
});

test("only verbatim requirements supplied to this spec review can require a correction", async () => {
  const composition = release("local", toolDefinitions);
  const registry = memoryRegistry();
  const pin = registry.start("requirements", { composition: registry.publish(composition, "test") });
  const clarification = { question: "What about trials?", answer: "Exclude free trials." };
  const job: Job = { slot: "specReview", base: "base", head: "head", diff: "+renew()",
    verifiedCommits: [{ id: "A", commit: "head" }], spec, tickets, checks: "passed", approved,
    clarifications: [clarification], focus: ["Check the invoice."] };
  const finding = (requirementQuote: string) => ({ requirementQuote, detail: "The implementation still renews." });
  const result: Output<"specReview"> = { findings: [], question: "", summary: "Check renewal." };
  expect(compile(schemas.specReview).check({ ...result, findings: ["Missing renewal test."] })).toBe(false);
  const runtime = install(composition, composition, async input => {
    if (input.slot === "specReview") input.spec.body += "Added by reviewer.";
    return result;
  });
  const session = runtime.session({ pin, composition, modelSizes, emit() {} });
  const invoke = runtime.invoker(session, session.signal);
  try {
    const standalone = { ...job, tickets: [tickets[0]], standaloneTicket: true as const };
    result.findings = [tickets[0].body, spec.testing[0].seam, spec.testing[0].catches, clarification.answer].map(finding);
    expect(await invoke(standalone)).toEqual(result);
    await expect(invoke({ ...job, clarifications: [] })).rejects.toThrow("verbatim");
    const planOnly = [finding("### Out of scope\n\nPlan changes."), finding(tickets[1].body)];
    result.findings = planOnly;
    expect(await invoke(job)).toEqual(result);
    for (const invalid of planOnly) {
      result.findings = [invalid];
      await expect(invoke(standalone)).rejects.toThrow("verbatim");
    }
    for (const quote of ["\n\n", "Allow undo at expiry.", "### Out of scope\nPlan changes.", job.diff, job.checks,
      clarification.question, job.focus![0], "Added by reviewer."]) {
      result.findings = [finding(tickets[0].body), finding(quote)];
      await expect(invoke(job)).rejects.toThrow("verbatim");
    }
    result.findings = [{ requirementQuote: tickets[0].body, detail: "  " }];
    await expect(invoke(job)).rejects.toThrow("discrepancy");
    result.findings = [];
    result.question = "Should the receipt also show expiry?";
    expect(await invoke(standalone)).toEqual(result);
  } finally { session.close("completed"); }
});

test("only verbatim rules from the cited input file can become hard standards findings", async () => {
  const composition = release("local", toolDefinitions);
  const registry = memoryRegistry();
  const pin = registry.start("reviews", { composition: registry.publish(composition, "test") });
  const evidence = { base: "base", head: "head", diff: "+x++", verifiedCommits: [{ id: "A", commit: "head" }] };
  const job: Job = { ...evidence, slot: "standardsReview", standards: [
    { path: "AGENTS.md", text: "Public APIs must be pure.  No mutation." },
    { path: "docs/STYLE.md", text: "Use named exports." },
  ] };
  const finding = { standardPath: "AGENTS.md", ruleQuote: "No mutation.", detail: "counter.ts:2 increments shared state" };
  const result: Output<"standardsReview"> = { findings: [finding], observations: [], summary: "Mutation" };
  expect(compile(schemas.standardsReview).check({ ...result,
    findings: [{ path: "counter.ts", rule: "Mutation", detail: "AGENTS.md says No mutation." }],
  })).toBe(false);
  const runtime = install(composition, composition, async () => result);
  const session = runtime.session({ pin, composition, modelSizes, emit() {} });
  const invoke = runtime.invoker(session, session.signal);
  try {
    const checked: Output<"standardsReview"> = await invoke(job);
    expect(checked).toEqual(result);
    await expect(invoke({ ...job, standards: [] })).rejects.toThrow("verbatim");
    for (const invalid of [
      { ...finding, standardPath: "counter.ts" }, { ...finding, standardPath: "./AGENTS.md" },
      { ...finding, standardPath: "docs/STYLE.md" },
      { ...finding, ruleQuote: "Avoid mutation." }, { ...finding, ruleQuote: "  " },
    ]) {
      result.findings = [finding, invalid];
      await expect(invoke(job)).rejects.toThrow("verbatim");
    }
    result.findings = [];
    result.observations = ["Possible mysterious name x"];
    expect(await invoke({ ...job, standards: [] })).toEqual(result);
    const leak = { ...job, spec, checks: "passed" };
    await expect(invoke(leak)).rejects.toThrow("Invalid harness input");
    const mixed = { ...evidence, slot: "specReview" as const, spec, tickets, checks: "passed", approved, standards: job.standards };
    await expect(invoke(mixed)).rejects.toThrow("Invalid harness input");
  } finally { session.close("completed"); }
});

test("a discovered rule must come from the same reviewer invocation", async () => {
  const composition = release("local", toolDefinitions);
  const registry = memoryRegistry();
  const pin = registry.start("reviews", { composition: registry.publish(composition, "test") });
  const path = "docs/architecture.md", rule = "Use **ports** for storage.";
  const job: Job = { slot: "standardsReview", base: "base", head: "head", diff: "+database()",
    verifiedCommits: [{ id: "A", commit: "head" }], standards: [] };
  const runtime = install(composition, composition, async (_, _prompt, _model, _cwd, _signal, _meter, options) => {
    await options?.readReviewFile?.(path);
    return { summary: "Direct database access", observations: [],
      findings: [{ standardPath: path, ruleQuote: rule, detail: "orders.ts:5 calls database() directly" }] };
  });
  const session = runtime.session({ pin, composition, modelSizes, emit() {} });
  const invoke = runtime.invoker(session, session.signal);
  try {
    await invoke(job, { async readReviewFile(axis, key) {
      expect([axis, key]).toEqual(["standardsReview", path]);
      return rule;
    } });
    await expect(invoke(job)).rejects.toThrow("verbatim");
    await expect(invoke(job, { async readReviewFile() { return "Another rule."; } })).rejects.toThrow("verbatim");
  } finally { session.close("completed"); }
});

test("switching profiles in either direction keeps the resumed prompt, projection and reasoning", async () => {
  using p = project();
  const calls: unknown[] = [];
  const executor: Executor = async (job, prompt, _model, _cwd, signal, _meter, options) => {
    calls.push([job.slot, digest(prompt), options?.reasoning, options?.project]);
    if (job.slot === "scout") return { kind: "found", text: "See billing.ts.", unresolved: [] };
    await options!.scout!("Where is cancellation handled?", signal);
    return { kind: "question", text: "Which behavior?" };
  };
  const original = { profile: "reference", reasoning: { interview: "low" } } as const;
  const candidate = { profile: "paired" } as const;
  async function ask(id: string, tuning: typeof original | typeof candidate) {
    const app = open({ id, tuning, model: "scripted", dir: p.dir, repo: p.repo, executor, check: ["true"] });
    try {
      await app.turn({ type: "say", text: "Cancel" });
      return app.composition;
    } finally { app.close(); }
  }
  const a = await ask("one", original);
  const b = await ask("two", candidate);
  expect(a).not.toBe(b);
  expect(await ask("one", candidate)).toBe(a);
  expect(await ask("two", original)).toBe(b);
  expect(calls.slice(0, 4)).toEqual([
    ["interview", expect.any(String), "low", false], ["scout", expect.any(String), "medium", false],
    ["interview", expect.any(String), "medium", false], ["scout", expect.any(String), "medium", true],
  ]);
  expect(calls.slice(4)).toEqual(calls.slice(0, 4));
});

test("the shared prefix forks only skill text and cache affinity, never tool grants or an agent transcript", () => {
  const local = release("local", toolDefinitions, { profile: "keyed" });
  const shared = release("local", toolDefinitions, { profile: "shared" });
  expect(changed(local, shared)).toEqual(Object.keys(local.bindings).filter(slot => slot !== "discuss" && slot !== "liveDiscuss" && slot !== "scout"));
  const library = shared.bindings.interview.skills;
  expect(library).toHaveLength(12);
  expect(library.filter(body => body.includes("name: ask-matt"))).toHaveLength(1);
  expect(library.filter(body => body.includes("name: code-review"))).toHaveLength(1);
  for (const [slot, binding] of Object.entries(shared.bindings)) {
    expect(binding.skills).toEqual(slot === "discuss" || slot === "liveDiscuss" || slot === "scout" ? [] : library);
    expect(binding.promptCache).toBe("process");
    expect(binding.context).toBe(local.bindings[slot].context);
    expect(binding.tools).toEqual(local.bindings[slot].tools);
    expect(binding.projection).toEqual(local.bindings[slot].projection);
  }
  expect(shared.bindings.implement.context).toBe("fresh");
  expect(shared.bindings.specReview.tools.map(t => t.name)).toEqual(["read_decision", "read_review_file"]);
  expect(shared.bindings.standardsReview.tools.map(t => t.name)).toEqual(["read_review_file"]);
  expect(() => compositionId({ ...local, bindings: { ...local.bindings,
    specReview: { ...local.bindings.specReview, promptCache: "global" as "process" },
  } })).toThrow("Invalid prompt cache scope");
});

test("lazy moves only the three supporting skills from keyed prompts to role-specific catalogs", () => {
  const keyed = release("local", toolDefinitions, { profile: "keyed" });
  const lazy = release("local", toolDefinitions, { profile: profile("lazy") });
  expect(changed(keyed, lazy)).toEqual(["interview", "implement", "smallBuild"]);
  for (const [slot, names] of Object.entries({ interview: ["grilling", "domain-modeling"], implement: ["tdd"], smallBuild: ["tdd"] })) {
    const { skillCatalog: pinned = [], ...before } = keyed.bindings[slot];
    const { skillCatalog, ...after } = lazy.bindings[slot];
    expect(after).toEqual({ ...before, skills: before.skills.slice(0, -names.length), tools: pinned.length ? before.tools : [...before.tools, loadSkillTool] });
    expect(skillCatalog!.map(s => s.name)).toEqual([...names, ...pinned.map(s => s.name)]);
    expect(skillCatalog!.map(s => s.body)).toEqual([...before.skills.slice(-names.length), ...pinned.map(s => s.body)]);
    const prompt = systemPrompt(lazy.bindings[slot]);
    for (const entry of skillCatalog!) {
      expect(entry.mode).toBe("available");
      expect(entry.body).toContain("description: " + entry.description);
      expect(prompt).toContain(JSON.stringify(entry.description));
      expect(prompt).not.toContain(entry.body);
    }
  }
});

test("resuming in either direction uses the pinned reader and skill body", async () => {
  const keyed = release("local", toolDefinitions, { profile: "keyed" });
  const lazy = release("local", toolDefinitions, { profile: "lazy" });
  lazy.bindings.implement.skillCatalog![0].body = "Earlier TDD version";
  const registry = memoryRegistry();
  for (const [host, saved] of [[keyed, lazy], [lazy, keyed]]) {
    const id = registry.publish(saved, "test");
    const pin = registry.start(id, { composition: id });
    const composition = registry.load(pin.composition);
    const runtime = install(host, composition, async (_, prompt, _model, _cwd, _signal, hooks, options) => {
      expect(prompt).toBe(systemPrompt(saved.bindings.implement));
      expect(options).toStrictEqual({
        reasoning: undefined, project: true, limits: saved.bindings.implement.limits,
        skills: saved.bindings.implement.skillCatalog!.map(({ name, body }) => ({ name, body })),
      });
      if (saved === lazy) hooks.tool("load_skill", { name: "tdd" })("completed", options!.skills![0].body);
      return { kind: "candidate", text: "Done" };
    });
    const session = runtime.session({ pin, composition, modelSizes, emit() {} });
    try {
      const invoke = runtime.invoker(session, session.signal);
      await invoke({ slot: "implement", spec, ticket: tickets[0], parent: "base", approved });
    } finally { session.close("completed"); }
  }
});

test("a different valid pin cannot swap in a reader after grant validation", () => {
  const keyed = release("local", toolDefinitions, { profile: "keyed" });
  const runtime = install(keyed, keyed, async () => {});
  const registry = memoryRegistry();
  const id = registry.publish(release("local", toolDefinitions, { profile: "lazy" }), "other");
  const pin = registry.start("other", { composition: id });
  expect(() => runtime.session({ pin, composition: registry.load(id), emit() {} }))
    .toThrow("installed composition");
});

test("a saved reader must match the exact tool and role grants", () => {
  const keyed = release("local", toolDefinitions, { profile: "keyed" });
  const lazy = release("local", toolDefinitions, { profile: "lazy" });
  const { interview, implement } = lazy.bindings;
  const base = keyed.bindings.interview;
  const reader = { ...loadSkillTool, description: "Different reader" };
  for (const binding of [
    { ...interview, delegates: [] },
    { ...interview, delegates: ["research"] },
    { ...interview, skillCatalog: implement.skillCatalog },
    { ...interview, skillCatalog: interview.skillCatalog!.map(s => ({ ...s, mode: "manual" as const })) },
    { ...interview, tools: base.tools },
    { ...interview, tools: [...base.tools, reader] },
    { ...interview, tools: implement.tools },
    { ...base, tools: interview.tools },
  ]) {
    const saved = { ...lazy, bindings: { ...lazy.bindings, interview: binding } };
    expect(() => install(keyed, saved, async () => {})).toThrow();
  }
});

test("prompt cache keys follow the pinned process across profile and planning cache changes", async () => {
  using p = project();
  async function run(id: string, profile: "keyed" | "paired", planningCache?: "process" | "default") {
    let key: string | undefined;
    const executor: Executor = async (_job, _instructions, _model, _cwd, _signal, hooks) => {
      key = hooks.promptCacheKey;
      return { kind: "question", text: "What changes?" };
    };
    const app = open({ id, tuning: { profile, planningCache }, model: "scripted", dir: p.dir, repo: p.repo, executor, check: ["true"] });
    try { await app.turn({ type: "say", text: "New feature" }); }
    finally { app.close(); }
    return key;
  }
  const first = await run("first", "keyed");
  expect(first).toMatch(/^[a-f0-9]{64}$/);
  expect(await run("first", "paired")).toBe(first);
  const second = await run("second", "paired");
  expect(second).toMatch(/^[a-f0-9]{64}$/);
  expect(second).not.toBe(first);
  expect(await run("second", "paired", "default")).toBe(second);
  expect(await run("third", "keyed", "default")).toBeUndefined();
  expect(await run("third", "paired")).toBeUndefined();
});

test("resuming restores effort defaults and a one-model override uses its own provider", async () => {
  using p = project();
  const calls: unknown[] = [];
  const executor: Executor = async (job, _prompt, model, _cwd, _signal, _meter, options) => {
    calls.push([model, options?.reasoning]);
    if (job.slot === "interview") return { kind: "wayfinder", text: "Map this" };
    return { kind: "clarify", destination: "", reopen: [], text: "Which teams?", notes: "", questions: [], fog: [] };
  };
  const options = {
    repo: p.repo, dir: p.dir, id: "profiles", check: ["true"], executor,
  };
  const ask = { type: "say", text: "Plan cancellation." } as const;
  const first = open({ ...options, modelSizes: { ...modelSizes, large: { model: "custom", reasoning: "low" } } });
  first.close();
  const app = open({ ...options, resume: true });
  try {
    await app.turn(ask);
    expect(calls.splice(0)).toEqual([["custom", "low"]]);
    await app.turn({ type: "say", text: "Yes, for both teams." });
    expect(calls.splice(0)).toEqual([["custom", "high"]]);
    app.setModel("zai/glm-5.4");
    await app.turn(ask);
    expect(calls.splice(0)).toEqual([["zai/glm-5.4", "high"]]);
    app.setModel(workflowModel);
    await app.turn(ask);
    expect(calls).toEqual([["custom", "high"]]);
  } finally { app.close(); }
});

test("planning, research and prototypes have independent, pinned grants", () => {
  const host = release("local", toolDefinitions);
  const { plan, grill, research, logic, ui } = host.bindings;
  expect(plan.skills[0]).toContain("name: wayfinder");
  expect(grill.skills[0]).toContain("name: grilling");
  expect(research.skills[0]).toContain("name: research");
  expect(research.tools.map(t => t.name)).toEqual(["list", "read_source", "read_decision"]);
  expect(logic.skills[0]).toContain("# Logic Prototype");
  expect(logic.skills[0]).not.toContain("# UI Prototype");
  expect(ui.skills[0]).toContain("# UI Prototype");
  expect(grill.tools.map(t => t.name)).toEqual(["scout_project", "read_prototype", "read_planning_ticket"]);
  expect(plan.tools.map(t => t.name)).toEqual(["scout_project", "read_planning_ticket"]);
  expect(logic.tools.map(t => t.name)).toEqual(["list", "read"]);
  expect(ui.tools.map(t => t.name)).toEqual(["list", "read", "write", "edit"]);
  for (const role of [plan, grill, logic, ui]) {
    expect(role.context).toBe(role === plan || role === grill ? "session" : "fresh");
  }
  expect(changed(host, release("local", toolDefinitions, { reasoning: { research: "low" } }))).toEqual(["research"]);
});

test("TDD workers can request the pinned design vocabulary in every profile", () => {
  for (const profile of Object.keys(profiles) as Profile[]) {
    const { implement, smallBuild } = release("local", toolDefinitions, { profile }).bindings;
    for (const binding of [implement, smallBuild]) {
      const design = binding.skillCatalog!.find(s => s.name === "codebase-design")!;
      expect(design.body).toContain("# Codebase Design");
      expect(systemPrompt(binding)).not.toContain(design.body);
      expect(binding.tools.filter(t => t.name === "load_skill")).toHaveLength(1);
    }
  }
});

test("both reviews can receive an entirely deferred refactor with separate worker provenance", () => {
  const entry = { id: "migrate", commit: "combined", worker: { base: "base", commit: "edit" } };
  const evidence = { base: "base", head: "combined", diff: "+x++", verifiedCommits: [], deferredCommits: [entry] };
  for (const job of [
    { slot: "standardsReview", ...evidence, standards: [] },
    { slot: "specReview", ...evidence, spec, tickets, checks: "passed", approved },
  ] as const) {
    const valid = compile(inputs[job.slot]).check;
    expect(valid(job)).toBe(true);
    expect(valid({ ...job, deferredCommits: [{ ...entry, worker: { commit: "edit" } }] })).toBe(false);
  }
});

test("slicing preserves passing batches and reserves deferred checks for wide refactors", () => {
  const { slice, implement } = release("local", toolDefinitions).bindings;
  expect(slice.instructions).toContain("Omit verification for ordinary tickets");
  expect(slice.instructions).toContain("expand–contract");
  expect(slice.instructions).toContain("verification set to deferred");
  expect(slice.instructions).toContain("verification set to integrate");
  expect(slice.instructions).toContain("list every deferred edit directly");
  expect(slice.instructions).toContain("assigns no edits");
  expect(implement.instructions).toContain("When ticket.verification is deferred");
  expect(implement.instructions).toContain("Skip review_change");
});
