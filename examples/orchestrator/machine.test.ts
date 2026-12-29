import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage as reply, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { createActor, toPromise } from "xstate";
import { createPi } from "../../lib/index.ts";
import { assertHarnessCompatible, digest, harnessId, memoryRegistry } from "../../lib/runshape/core/index.ts";
import { bindGraph, type Session } from "../../lib/runshape/sdk/index.ts";
import { sqliteRegistry } from "../../lib/runshape/sqlite/index.ts";
import { openStore } from "../granularity-gradient/database.ts";
import { agents, type Artifact } from "./agents.ts";
import { factoryDefinition, factoryGraph, workerToolOptions } from "./definition.ts";
import { runFactory } from "./factory.ts";
import { orchestration, type Execution, type Store } from "./machine.ts";
import { deliveries } from "./sqlite.ts";

let root: string;
let repo: string;
let path: string;
let gradient: ReturnType<typeof openStore>;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "delivery-"));
  repo = join(root, "repo");
  path = join(root, "db");
  execFileSync("git", ["init", "-q", repo]);
  gradient = openStore(path, "fixture");
});
afterEach(() => {
  gradient.close();
  rmSync(root, { recursive: true, force: true });
});

function populate() {
  gradient.commit({ revision: 0, items: [
    { id: 1, title: "far", kind: "intent", status: "active", criteria: [] },
    { id: 2, title: "edit", kind: "ready", status: "active", criteria: ["replace hello with world"] },
    { id: 3, title: "later", kind: "ready", status: "active", criteria: ["other"] },
  ] });
}
const approved = { decision: "approve" as const, summary: "matches", checks: [{ met: true, evidence: "+world" }] };
const fake: Execution<string> = {
  async work(_, started) { started("worker"); return { artifact: "patch" }; },
  async recover() { throw new Error("unexpected recovery"); },
  async review() { return approved; },
  async intact() { return true; },
};
function run<A>(store: Store<A>, execution: Execution<A>, resume?: string) {
  return toPromise(createActor(orchestration(store, execution), { input: { resume } }).start()).then(r => r.job);
}

test("empty projects stay empty, approval updates exactly the first ready item once", async () => {
  const store = deliveries<string>(repo, path, "fixture");
  try {
    expect(await run(store, fake)).toBeUndefined();
    expect(store.list()).toHaveLength(0);
    populate();
    const job = (await run(store, fake))!;
    expect(job.outcome).toBe("reviewed");
    expect(gradient.read().items.map(i => i.status)).toEqual(["active", "reviewed", "active"]);
    expect(gradient.read().items[1].delivery).toBe(job.id);
    expect(await run(store, fake, job.id)).toEqual(job);
    expect(gradient.read().revision).toBe(2);
  } finally { store.close(); }
});

test("missing evidence, a negative decision and worker failure leave the backlog active", async () => {
  populate();
  const store = deliveries<string>(repo, path, "fixture");
  try {
    for (const review of [{ ...approved, checks: [] }, { ...approved, decision: "changes_requested" as const }]) {
      expect((await run(store, { ...fake, review: async () => review }))?.outcome).toBe("changes_requested");
    }
    expect((await run(store, { ...fake, work: async () => ({ error: "failed", artifact: "partial" }) }))?.outcome)
      .toBe("blocked");
    expect((await run(store, { ...fake, async work() { return { failure: "failed", artifact: "partial" }; } }))?.outcome)
      .toBe("blocked");
    const changed = await run(store, { ...fake, intact: async () => false });
    expect(changed?.outcome).toBe("blocked");
    expect(changed?.work?.error).toContain("changed");
    expect(gradient.read().revision).toBe(1);
  } finally { store.close(); }
});

test("a concurrent claim fails and a backlog edit makes a review stale", async () => {
  populate();
  const store = deliveries<string>(repo, path, "fixture");
  const other = deliveries<string>(repo, path, "fixture");
  try {
    const job = await run(store, { ...fake, async review() {
      expect(() => other.claim()).toThrow("Active delivery");
      expect(() => other.claim(store.list()[0].id)).toThrow("still owned");
      const latest = gradient.read();
      latest.items[1].title = "changed";
      gradient.commit(latest);
      return approved;
    } });
    expect(job?.outcome).toBe("stale");
    expect(gradient.read().items[1]).toMatchObject({ title: "changed", status: "active" });
  } finally { store.close(); other.close(); }
});

test("review retry uses the saved artifact and never invokes the worker twice", async () => {
  populate();
  const store = deliveries<string>(repo, path, "fixture");
  try {
    await expect(run(store, { ...fake, async review() { throw new Error("offline"); } })).rejects.toThrow("offline");
  } finally { store.close(); }
  const reopened = deliveries<string>(repo, path, "fixture");
  try {
    const job = await run(reopened, { ...fake, async work() { throw new Error("replayed"); } }, reopened.list()[0].id);
    expect(job?.outcome).toBe("reviewed");
  } finally { reopened.close(); }
});

test("SIGKILL during editing recovers the patch without replay or a fabricated decision", async () => {
  populate();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  writeFileSync(join(repo, "greeting"), "hello\n");
  git("add", "greeting");
  git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-qm", "base");
  const crashed = Bun.spawnSync([process.execPath, "-e", `
    import { runFactory } from "./factory.ts";
    import { createFauxCore, fauxAssistantMessage as reply, fauxToolCall } from "@earendil-works/pi-ai";
    import { createPi } from "../../lib/index.ts";
    const provider = createFauxCore({});
    provider.setResponses([
      reply(fauxToolCall("write", { path: "greeting", content: "world\\n" }), { stopReason: "toolUse" }),
      () => process.kill(process.pid, "SIGKILL"),
    ]);
    await runFactory({ repo: process.env.REPO, path: process.env.DB, project: "fixture",
      connect: async () => createPi(provider.getModel(), provider.streamSimple) });
  `], { cwd: import.meta.dir, env: { ...process.env, REPO: repo, DB: path, XDG_STATE_HOME: root } });
  expect(crashed.signalCode).toBe("SIGKILL");
  const store = deliveries<Artifact>(repo, path, "fixture");
  const resume = store.batch.list()[0].id;
  store.close();
  const { report, runs } = await runFactory({ repo, path, project: "fixture", resume,
    connect: async () => { throw new Error("duplicate"); } });
  const job = report.jobs[0];
  expect(job).toMatchObject({ outcome: "blocked", work: { failure: "interrupted", recovered: true } });
  expect(job.review).toBeUndefined();
  expect(runs).toHaveLength(2);
  const reopened = deliveries(repo, path, "fixture");
  try {
    const trace = reopened.trace(resume);
    expect(trace.filter(e => e.type === "run.start")[1].previous).toBe(runs[0]);
    expect(trace.filter(e => e.type === "harness.start")).toHaveLength(1);
    const { invocation, call } = trace.findLast(e => e.run === runs[0] && e.type === "call.start" && e.kind === "model")!;
    expect(trace.find(e => e.type === "run.end")).toMatchObject({
      run: runs[0], status: "interrupted", partial: true, toolCalls: 1, artifacts: 0,
      unfinishedInvocations: [invocation], unfinishedCalls: [{ invocation, call }],
    });
    expect(trace.find(e => e.type === "partial")?.run).toBe(runs[1]);
    expect(readFileSync(job.work!.artifact!.patch, "utf8")).toContain("+world");
    git("apply", "--check", job!.work!.artifact!.patch);
    expect(readFileSync(join(repo, "greeting"), "utf8")).toBe("hello\n");
    expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  } finally {
    reopened.close();
  }
}, 20_000);

test("worker and reviewer receive distinct models, permissions and evidence", async () => {
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.org",
    "commit", "--allow-empty", "-qm", "base"], { cwd: repo });
  const provider = createFauxCore({});
  const models: (string | undefined)[] = [];
  populate();
  const composition = factoryDefinition({ worker: "implementer", reviewer: "critic" });
  const worker = composition.bindings.implement;
  expect(worker.tools.map(t => t.name)).toEqual(["list", "read", "search", "write", "edit", "check"]);
  const [, read, , write] = worker.tools;
  worker.tools = [{ ...write, description: "Write the requested greeting." }, read];
  worker.limits.toolCalls = 1;
  const tools: ReturnType<typeof getCurrentTools>[] = [];
  let review = "";
  provider.setResponses([
    context => {
      tools.push(getCurrentTools(context.messages));
      return reply(fauxToolCall("write", { path: "greeting", content: "world\n" }), { stopReason: "toolUse" });
    },
    reply('{"decision":"candidate","summary":"private worker narrative"}'),
    context => {
      tools.push(getCurrentTools(context.messages));
      review = JSON.stringify(context.messages);
      return reply(JSON.stringify(approved));
    },
  ]);
  const { report } = await runFactory({
    repo, path, project: "fixture", limits: { maxItems: 1 }, artifacts: join(root, "artifacts"),
    composition,
    connect: async model => {
      models.push(model);
      return createPi(provider.getModel(), provider.streamSimple);
    },
  });
  expect(report.jobs[0].outcome).toBe("reviewed");
  expect(report.tokens.worker).toBeGreaterThan(0);
  expect(report.tokens.reviewer).toBeGreaterThan(0);
  expect(models).toEqual(["implementer", "critic"]);
  expect(tools).toEqual([[...worker.tools], []]);
  const store = deliveries(repo, path, "fixture");
  try {
    expect(store.trace(report.id).filter(e => e.type === "tool").map(e => e.name)).toEqual(["write"]);
  } finally { store.close(); }
  expect(review).toContain("replace hello with world");
  expect(review).toContain("+world");
  expect(review).not.toContain("private worker narrative");
});

test("a worker loads pinned skill text on demand and spends a normal tool call", async () => {
  populate();
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.org",
    "commit", "--allow-empty", "-qm", "base"], { cwd: repo });
  const composition: ReturnType<typeof factoryDefinition> = JSON.parse(execFileSync(process.execPath,
    [join(import.meta.dir, "release.ts"), "definition", "--skill-reader"], { encoding: "utf8" }));
  const worker = composition.bindings.implement;
  worker.limits.toolCalls = 1;
  const skill = { name: "greet", description: "Greeting conventions", body: "Use a private greeting." };
  const options = { composition, repo, path, project: "fixture", artifacts: join(root, "artifacts") };
  worker.skillCatalog = [{ ...skill, mode: "manual" }];
  await expect(runFactory(options)).rejects.toThrow("manual skills");
  worker.skillCatalog = [{ ...skill, mode: "available" }];
  const provider = createFauxCore({});
  const seen: string[] = [];
  provider.setResponses([
    ({ messages }) => {
      seen.push(JSON.stringify(messages));
      return reply(fauxToolCall("load_skill", { name: skill.name }), { stopReason: "toolUse" });
    },
    ({ messages }) => {
      seen.push(JSON.stringify(messages));
      return reply(fauxToolCall("write", { path: "greeting", content: "world" }), { stopReason: "toolUse" });
    },
  ]);
  const { report } = await runFactory({ ...options,
    connect: async () => createPi(provider.getModel(), provider.streamSimple) });
  expect(seen[0]).toContain(skill.description);
  expect(seen[0]).not.toContain(skill.body);
  expect(seen[1]).toContain(skill.body);
  expect(report.jobs[0].work?.failure).toBe("exhausted");
  const store = deliveries(repo, path, "fixture");
  try {
    const trace = store.trace(report.id);
    expect(trace.filter(e => e.type === "call.start" && e.kind === "tool").map(e => [e.name, e.policy]))
      .toEqual([["load_skill", "allowed"], ["write", "denied"]]);
    expect(JSON.stringify(trace)).not.toContain(skill.body);
  } finally { store.close(); }
});

test("a worker's explicit blocker retains partial edits and skips review", async () => {
  populate();
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.org",
    "commit", "--allow-empty", "-qm", "base"], { cwd: repo });
  const provider = createFauxCore({});
  provider.setResponses([
    reply(fauxToolCall("write", { path: "partial", content: "draft\n" }), { stopReason: "toolUse" }),
    reply('{"decision":"blocked","summary":"Missing prerequisite."}'),
  ]);
  const { report } = await runFactory({ repo, path, project: "fixture", artifacts: join(root, "artifacts"),
    connect: async () => createPi(provider.getModel(), provider.streamSimple) });
  const job = report.jobs[0];
  expect(job).toMatchObject({ outcome: "blocked", work: { error: "Missing prerequisite." } });
  expect(readFileSync(job.work!.artifact!.patch, "utf8")).toContain("+draft");
  expect(job.review).toBeUndefined();
  expect(provider.state.callCount).toBe(2);
});

test("cancelled workers hand off partial edits and release the worktree even if Pi stalls", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "base");
  const caller = new AbortController();
  const provider = createFauxCore({});
  provider.setResponses([
    reply(fauxToolCall("write", { path: "draft", content: "partial\n" }), { stopReason: "toolUse" }),
    () => {
      caller.abort(new Error("cancelled by caller"));
      return new Promise<never>(() => {});
    },
  ]);
  const registry = memoryRegistry();
  const composition = factoryDefinition();
  const pin = registry.start("cancel", { composition: registry.publish(composition, "local") });
  const { execution, bindings } = agents(repo, () => session, {
    artifacts: join(root, "artifacts"), connect: async () => createPi(provider.getModel(), provider.streamSimple),
  });
  const session: Session = bindGraph(factoryGraph(), bindings)({ composition, pin, emit() {} });
  const work = await execution.work({ id: 1, title: "draft", criteria: ["edit"] }, () => {}, caller.signal);
  session.close("cancelled");
  expect(work).toMatchObject({ failure: "cancelled", error: "cancelled by caller" });
  expect(readFileSync(work.artifact!.patch, "utf8")).toContain("+partial");
  expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
});

test("a paused batch retains A after promotion, while new deliveries run B across separate roots", async () => {
  populate();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const commit = () => git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "base");
  commit();
  const original = git("rev-parse", "HEAD");
  const options = { repo, path, project: "fixture", artifacts: join(root, "artifacts") };
  const store = deliveries<Artifact>(repo, path, "fixture");
  try {
    const registry = sqliteRegistry(store.db);
    const publish = (name: string) => registry.publish(factoryDefinition({ worker: name, reviewer: name }), name);
    const a = publish("A"), b = publish("B");
    registry.move("prod", 0, a, "test", "start");
    const provider = createFauxCore({});
    const proposal = (file: string) => [
      reply(fauxToolCall("write", { path: file, content: "world\n" }), { stopReason: "toolUse" }),
      reply('{"decision":"candidate","summary":"ready"}'),
    ];
    provider.setResponses([...proposal("first"), reply(JSON.stringify(approved)),
      ...proposal("second"), reply(JSON.stringify(approved)), ...proposal("third"), reply(JSON.stringify(approved))]);
    const calls: string[] = [];
    const connect = async (id?: string) => {
      calls.push(id!);
      if (calls.length === 2) throw new Error("offline");
      return createPi(provider.getModel(), provider.streamSimple);
    };
    const request = { ...options, label: "prod", request: "one", limits: { maxItems: 1 }, connect };
    await expect(runFactory(request)).rejects.toThrow("offline");
    const resume = store.batch.list()[0].id;
    registry.move("prod", 1, b, "test", "promote", {
      composition: b, evaluator: "test", decision: "accept", reference: "trial", scope: "terminal_process", evaluatedAt: Date.now(),
    });
    commit();
    const old = await runFactory({ ...options, resume, connect });
    expect(old.pin).toMatchObject({ composition: a, label: "prod", revision: 1 });
    expect(old.report.jobs[0].work?.artifact?.base).toBe(original);
    expect(old.runs).toHaveLength(2);
    expect((await runFactory(request)).runs).toEqual(old.runs);
    expect(calls).toEqual(["A", "A", "A"]);
    const state = gradient.read();
    state.items.push({ ...state.items[2], id: 4, title: "third" });
    gradient.commit(state);
    const fresh = await runFactory({ ...options, label: "prod", connect });
    expect(fresh.pin).toMatchObject({ composition: b, revision: 2 });
    expect(fresh.report.jobs.map(j => j.outcome)).toEqual(["reviewed", "reviewed"]);
    expect(calls.slice(3)).toEqual(["B", "B", "B", "B"]);
    expect(fresh.runs).toHaveLength(2);
    const events = store.trace(fresh.report.id);
    expect(events.filter(e => e.type === "run.end").map(e => e.status)).toEqual(["continued", "completed"]);
    expect(events.filter(e => e.type === "run.start")[1]).toMatchObject({ previous: fresh.runs[0], snapshot: fresh.pin.snapshot });
    expect(JSON.stringify(events)).not.toContain("world");
  } finally { store.close(); }
}, 30_000);

test("worker pins immutable command arguments separately from model-facing tools", () => {
  const worker = factoryDefinition().bindings.implement;
  const { checks } = workerToolOptions;
  expect(Reflect.set(workerToolOptions, "write", false)).toBe(false);
  expect(Reflect.set(checks, "whitespace", ["git", "--version"])).toBe(false);
  expect(Reflect.set(checks.whitespace, 1, "--version")).toBe(false);
  expect(worker.resources).toBe(digest(workerToolOptions));
  expect(JSON.stringify(worker.tools)).not.toContain("--check");
  const changed = { ...worker, resources: digest({ write: true, checks: { whitespace: ["git", "--version"] } }) };
  expect(harnessId(changed)).not.toBe(harnessId(worker));
  expect(() => assertHarnessCompatible(changed, worker)).toThrow("resources");
});

test("refuse executable drift and expanded authority before pinning or claiming work", async () => {
  populate();
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.org",
    "commit", "--allow-empty", "-qm", "base"], { cwd: repo });
  const composition = factoryDefinition();
  const options = { repo, path, project: "fixture", composition };
  const { implement, review } = composition.bindings;
  const [, read, , write, edit, check] = implement.tools;
  const resources = implement.resources;
  delete implement.resources;
  await expect(runFactory(options)).rejects.toThrow("resources");
  implement.resources = digest({ write: true, checks: { whitespace: ["git", "--version"] } });
  await expect(runFactory(options)).rejects.toThrow("resources");
  implement.resources = resources;
  for (const h of [implement, review]) {
    h.context = "fork";
    await expect(runFactory(options)).rejects.toThrow("context");
    h.context = "fresh";
    h.projection = ["plan"];
    await expect(runFactory(options)).rejects.toThrow("section");
    delete h.projection;
  }
  review.tools = [write];
  await expect(runFactory(options)).rejects.toThrow("capability");
  review.tools = [];
  review.limits.toolCalls = 1;
  await expect(runFactory(options)).rejects.toThrow("capability");
  review.limits.toolCalls = 0;
  implement.tools = [{ ...edit, name: "shell" }];
  await expect(runFactory(options)).rejects.toThrow("not granted");
  implement.tools = [{ ...edit, parameters: write.parameters }];
  await expect(runFactory(options)).rejects.toThrow("parameters mismatch");
  implement.tools = [read, check];
  await expect(runFactory(options)).rejects.toThrow("editing tool");
  implement.tools = [edit];
  implement.limits.toolCalls = 41;
  await expect(runFactory(options)).rejects.toThrow("capability");
  implement.limits.toolCalls = 0;
  await expect(runFactory(options)).rejects.toThrow("tool call");
  implement.limits.toolCalls = 1;
  composition.limits.artifacts = 0;
  await expect(runFactory(options)).rejects.toThrow("capacity");
  composition.graph.lock = digest("drift");
  await expect(runFactory(options)).rejects.toThrow("dependencies");
  const store = deliveries(repo, path, "fixture");
  try {
    expect(store.batch.list()).toEqual([]);
    expect(store.list()).toEqual([]);
  } finally { store.close(); }
});

test("transition exhaustion entering approval cannot publish the reviewed item", async () => {
  populate();
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.org",
    "commit", "--allow-empty", "-qm", "base"], { cwd: repo });
  const provider = createFauxCore({});
  provider.setResponses([
    reply(fauxToolCall("write", { path: "greeting", content: "world\n" }), { stopReason: "toolUse" }),
    reply('{"decision":"candidate","summary":"ready"}'), reply(JSON.stringify(approved)),
  ]);
  const composition = factoryDefinition();
  composition.limits.transitions = 8; // verifying -> approved would be the ninth
  const options = { repo, path, project: "fixture", artifacts: join(root, "artifacts") };
  await expect(runFactory({ ...options, composition,
    connect: async () => createPi(provider.getModel(), provider.streamSimple),
  })).rejects.toThrow("Transition budget");
  const store = deliveries(repo, path, "fixture");
  try {
    expect(gradient.read().revision).toBe(1);
    expect(store.list()[0].outcome).toBeUndefined();
    expect(store.list()[0].review).toEqual(approved);
    expect(store.trace(store.batch.list()[0].id).at(-1)?.status).toBe("exhausted");
  } finally { store.close(); }
});
