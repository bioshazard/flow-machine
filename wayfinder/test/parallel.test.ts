import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitIntegration } from "../adapters/git.ts";
import type { Job, Meter, Outcome, Ticket, Worker as Assignment } from "../application/ports.ts";
import { open } from "../compose.ts";
import type { BudgetProfile } from "../release.ts";
import { project, spec, tickets } from "./subscriptions.ts";

const [cancel, undo] = [tickets[0], { ...tickets[1], dependsOn: [] }];
const receipt = { id: "C", title: "Cancellation receipt", body: "Explain when access ends.", dependsOn: ["A"] };

// A and B can pass separately even when undo fails to reverse cancellation.
const check = `
import { existsSync } from "node:fs";
import assert from "node:assert/strict";
const paid = { renew: true };
const cancel = existsSync("cancel.js") && (await import("./cancel.js")).cancel;
const undo = existsSync("undo.js") && (await import("./undo.js")).undo;
if (cancel) assert.equal(cancel(paid).renew, false);
if (undo) assert.equal(undo(paid).renew, true);
if (cancel && undo) assert.deepEqual(undo(cancel(paid)), paid);
`;

type Worker = { id: string; cwd: string; parent: string };
function edit({ cwd, id }: Worker) {
  if (id === "A") writeFileSync(join(cwd, "cancel.js"), "export const cancel = s => ({ ...s, renew: false });");
  else if (id === "B") writeFileSync(join(cwd, "undo.js"), "export const undo = s => ({ ...s, renew: true });");
  else writeFileSync(join(cwd, id === "C" ? "receipt.md" : "correction.md"), "Access ends at expiry.");
}

function scenario(plan: Ticket[] = [cancel, undo], budget?: BudgetProfile) {
  const p = project();
  const workers: Worker[] = [];
  const steps: string[] = [];
  const activity: (Assignment & { outcomes: Outcome[] })[] = [];
  const reviews: Extract<Job, { slot: "specReview" | "standardsReview" }>[] = [];
  const script = {
    async edit(worker: Worker, _signal: AbortSignal, _hooks: Meter) { edit(worker); },
    failed() {},
    advanced(_commit: string) {},
    combining() {},
    correction: false,
  };
  const start = () => open({
    ...p, id: "parallel", model: "scripted", tuning: { budget }, check: [process.execPath, "-e", check],
    onStep(step) {
      steps.push(step);
      return status => steps.push(step + "." + status);
    },
    progress(text) { steps.push(text); },
    onWorker(worker) {
      const outcomes: Outcome[] = [];
      activity.push({ ...worker, outcomes });
      return outcome => outcomes.push(outcome);
    },
    integration(options) {
      const git = gitIntegration(options);
      return {
        ...git,
        async prepare(...args) {
          try { return await git.prepare(...args); }
          catch (error) { script.failed(); throw error; }
        },
        async combine(...args) {
          script.combining();
          return git.combine(...args);
        },
        async advance(...args) {
          await git.advance(...args);
          script.advanced(args[1]);
        },
      };
    },
    async executor(job, _instructions, _model, cwd, signal, hooks) {
      switch (job.slot) {
        case "interview": return { kind: "spec", text: spec.title };
        case "spec": return spec;
        case "slice": return { tickets: plan };
        case "implement": {
          const worker = { id: job.ticket.id, parent: job.parent, cwd: cwd! };
          workers.push(worker);
          await script.edit(worker, signal, hooks);
          return { kind: "candidate", text: job.ticket.title };
        }
        case "standardsReview":
          reviews.push(job);
          return { summary: "OK", findings: [], observations: [] };
        case "specReview":
          reviews.push(job);
          return { summary: "Checked", question: "", findings: script.correction && reviews.length <= 2
            ? [{ requirementQuote: receipt.body, detail: "Clarify expiry" }] : [] };
      }
    },
  });
  let app = start();
  return {
    ...p, workers, reviews, script, activity, steps,
    get app() { return app; },
    async build(signal?: AbortSignal) {
      const tests = await app.turn({ type: "say", text: spec.title });
      const result = await app.turn({ type: "confirmTesting", id: tests.testingId! });
      return app.turn({ type: "approve", build: true, revision: result.revision! }, signal);
    },
    async restart() { app.close(); app = start(); return app.turn({ type: "resume" }); },
    [Symbol.dispose]() { app.close(); p[Symbol.dispose](); },
  };
}

test("A releases C while B edits, both reviewers check the result and only Spec checks its correction", async () => {
  using f = scenario([receipt, cancel, undo]);
  const started = Promise.withResolvers<void>();
  const landed = Promise.withResolvers<void>();
  f.script.correction = true;
  f.script.edit = async worker => {
    if (worker.id === "A") await started.promise;
    if (worker.id === "B") {
      started.resolve();
      await landed.promise;
      expect(existsSync(join(worker.cwd, "cancel.js"))).toBe(false);
    }
    if (worker.id === "C") expect(existsSync(join(worker.cwd, "cancel.js"))).toBe(true);
    edit(worker);
  };
  f.script.advanced = commit => {
    if (f.git("ls-tree", "--name-only", commit, "receipt.md")) landed.resolve();
  };
  const result = await f.build();
  expect(result.phase).toBe("delivered");
  const [a, c, b, fix] = result.integrated;
  expect(f.activity).toMatchObject([
    { ticketId: "A", correction: false, outcomes: [{ status: "completed", candidate: a.commit }] },
    { ticketId: "B", correction: false, outcomes: [{ status: "completed", candidate: b.worker!.commit }] },
    { ticketId: "C", parent: a.commit, outcomes: [{ status: "completed", candidate: c.commit }] },
    { slot: "standardsReview", head: b.commit, outcomes: [{ status: "completed", findings: 0 }] },
    { slot: "specReview", head: b.commit, outcomes: [{ status: "completed", findings: 1 }] },
    { ticketId: fix.id, correction: true, parent: b.commit, outcomes: [{ status: "completed", candidate: fix.commit }] },
    { slot: "specReview", head: fix.commit, focused: true, outcomes: [{ status: "completed", findings: 0 }] },
  ]);
  expect(b.worker?.base).toBe(f.base);
  expect(f.git("rev-parse", b.worker!.commit + "^")).toBe(f.base);
  expect(f.git("diff", "--name-only", f.base, b.worker!.commit)).toBe("undo.js");
  expect(f.git("for-each-ref", "refs/wayfinder/")).toBe("");
  expect(result.integrated.map(t => t.id)).toEqual(["A", "C", "B", "review-" + b.commit]);
  expect(f.workers.slice(0, 2).map(w => w.parent)).toEqual([f.base, f.base]);
  expect(f.workers.slice(2).map(w => w.parent)).toEqual([a.commit, b.commit]);
  expect(new Set(f.workers.map(w => w.cwd)).size).toBe(4);
  expect(f.git("rev-list", "--reverse", "--parents", "main.." + f.app.branch).split("\n")).toEqual([
    a.commit + " " + f.base, c.commit + " " + a.commit, b.commit + " " + c.commit, fix.commit + " " + b.commit,
  ]);
  expect(f.reviews.map(job => job.head)).toEqual([b.commit, b.commit, fix.commit]);
  expect(f.reviews[2].focus).toEqual(["Spec · “Explain when access ends.” — Clarify expiry"]);
  expect(result.reviews?.at(-1)?.focus).toEqual({ standards: b.commit, spec: fix.commit });
  for (const review of f.reviews) {
    expect(review.verifiedCommits).toEqual(review.head === fix.commit ? result.integrated : [a, c, b]);
    for (const file of ["cancel.js", "undo.js", "receipt.md"]) expect(review.diff).toContain(file);
  }
  expect(f.git("rev-parse", "HEAD")).toBe(f.base);
  expect(f.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
}, 20_000);

test("generous fills four slots and refills one after each landing while three siblings still edit", async () => {
  // C is first in the plan but blocked by A. F is ready from the start.
  const extras = ["D", "E", "F"].map(id => ({ ...undo, id, title: "Notice " + id }));
  using f = scenario([receipt, cancel, undo, ...extras], "generous");
  const release = Promise.withResolvers<void>();
  // On a preparation failure the machine drains running workers and won't
  // start F. Let the siblings finish so the test reports the original error.
  f.script.failed = release.resolve;
  f.script.edit = async worker => {
    if (["B", "D", "E"].includes(worker.id)) await release.promise;
    if (worker.id === "F") release.resolve();
    if (["A", "B", "C"].includes(worker.id)) edit(worker);
    else writeFileSync(join(worker.cwd, worker.id + ".md"), "Cancellation notice");
  };
  const result = await f.build();
  expect(result.phase, result.message).toBe("delivered");
  const [a, c] = result.integrated;
  expect(f.activity.slice(0, 6)).toMatchObject([
    ...["A", "B", "D", "E"].map(ticketId => ({ ticketId, parent: f.base })),
    { ticketId: "C", parent: a.commit },
    { ticketId: "F", parent: c.commit },
  ]);
  expect(result.integrated.map(t => t.id).sort()).toEqual(["A", "B", "C", "D", "E", "F"]);
  const tip = f.git("rev-parse", f.app.branch);
  expect(f.reviews.map(job => job.head)).toEqual([tip, tip]);
}, 20_000);

test("recover an advanced combined commit and a sibling that finished before shutdown", async () => {
  using f = scenario([cancel, undo, receipt]);
  const startedC = Promise.withResolvers<void>();
  const advancedB = Promise.withResolvers<void>();
  f.script.edit = async worker => {
    if (worker.id === "B") await startedC.promise;
    if (worker.id === "C") {
      startedC.resolve();
      await advancedB.promise;
    }
    edit(worker);
  };
  f.script.advanced = commit => {
    if (f.git("rev-parse", commit + "^") === f.base) return;
    advancedB.resolve();
    throw new Error("lost power");
  };
  await expect(f.build()).rejects.toThrow("lost power");
  const b = f.git("rev-parse", f.app.branch);
  const a = f.git("rev-parse", b + "^");
  expect(f.app.state()).toMatchObject({
    intent: { id: "B", parent: a, candidate: b },
    prepared: [{ id: "C", parent: a }],
  });
  expect(f.activity.map(w => w.outcomes.map(o => o.status))).toEqual([["completed"], ["completed"], ["completed"]]);
  f.script.advanced = () => {};
  const result = await f.restart();
  const c = f.git("rev-parse", f.app.branch);
  expect(result).toMatchObject({ phase: "delivered", head: c });
  expect(result.integrated).toMatchObject([
    { id: "A", commit: a }, { id: "B", commit: b, worker: { base: f.base } }, { id: "C", commit: c, worker: { base: a } },
  ]);
  expect(f.git("rev-parse", c + "^")).toBe(b);
  expect(f.workers.map(w => w.parent)).toEqual([f.base, f.base, a]);
  expect(f.activity.slice(3).map(w => w.slot)).toEqual(["standardsReview", "specReview"]);
  expect(f.reviews.map(r => r.head)).toEqual([c, c]);
}, 20_000);

test("a transient integration error retries the saved commit without spending another worker call", async () => {
  using f = scenario();
  f.script.combining = () => { throw new Error("Git temporarily unavailable"); };
  const blocked = await f.build();
  expect(blocked.phase).toBe("blocked");
  expect(blocked.message).toContain("Git temporarily unavailable");
  // The second candidate check can overlap the first integration.
  expect(f.steps.filter(event => event.startsWith("verifyCandidate")).sort()).toEqual([
    "verifyCandidate", "verifyCandidate", "verifyCandidate.completed", "verifyCandidate.completed",
  ]);
  expect(f.steps.filter(event => !event.startsWith("verifyCandidate"))).toEqual([
    "saveSpec", "saveSpec.completed", "savePlan", "savePlan.completed", "integrate", "integrate.completed", "combine", "combine.failed",
  ]);
  f.steps.length = 0;
  const original = blocked.prepared![0].candidate;
  f.git("gc", "--prune=now", "--quiet");
  f.script.combining = () => {};
  const result = await f.restart();
  expect(result.phase).toBe("delivered");
  expect(result.integrated[1].worker?.commit).toBe(original);
  expect(f.steps).toEqual(["combine", "combine.completed", "integrate", "integrate.completed", "check", "check.completed"]);
  expect(f.workers).toHaveLength(2);
}, 20_000);

test("a reported candidate that fails the host check ends as a failed worker", async () => {
  using f = scenario([cancel]);
  f.script.edit = async worker => writeFileSync(join(worker.cwd, "cancel.js"), "export const cancel = s => s;");
  const result = await f.build();
  expect(result.message).toContain("Check failed");
  expect(f.steps.slice(-2)).toEqual(["verifyCandidate", "verifyCandidate.failed"]);
  expect(f.activity.map(w => w.outcomes)).toEqual([[{ status: "failed" }]]);
}, 20_000);

test("a failed worker drains its active peer and preserves its checked work for resume", async () => {
  using f = scenario([cancel, undo, { ...receipt, dependsOn: [] }]);
  const failed = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  f.script.failed = failed.resolve;
  f.script.edit = async worker => {
    if (worker.id === "A") throw new Error("worker offline");
    await finish.promise;
    edit(worker);
  };
  const turn = f.build();
  try {
    await failed.promise;
    expect(f.app.state().phase).toBe("working");
  } finally { finish.resolve(); }
  expect((await turn).phase).toBe("blocked");
  expect(f.workers.map(w => w.id).sort()).toEqual(["A", "B"]);
  expect(f.activity.map(w => w.outcomes.map(o => o.status))).toEqual([["failed"], ["completed"]]);
  expect(f.reviews).toHaveLength(0);
  f.script.edit = async worker => edit(worker);
  const result = await f.restart();
  expect(result.phase).toBe("delivered");
  expect(f.workers.map(w => w.id).sort()).toEqual(["A", "A", "B", "C"]);
  expect(f.activity.slice(2).map(w => w.slot === "implement" ? w.ticketId : w.slot))
    .toEqual(["A", "C", "standardsReview", "specReview"]);
}, 20_000);

test("cancelling two active workers closes both meters and removes both worktrees before resume", async () => {
  using f = scenario();
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const late: (() => void)[] = [];
  f.script.edit = async (_, signal, hooks) => {
    hooks.model();
    late.push(() => hooks.turn(1));
    if (late.length === 2) started.resolve();
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  };
  const turn = f.build(controller.signal);
  await started.promise;
  controller.abort(new Error("cancel active workers"));
  await expect(turn).rejects.toThrow("cancel active workers");
  expect(f.activity.map(w => w.outcomes)).toEqual([[{ status: "cancelled" }], [{ status: "cancelled" }]]);
  for (const meter of late) expect(meter).toThrow("Invocation ended");
  expect(f.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  expect(f.git("branch", "--list")).toBe("* main");
  expect(f.workers.every(w => !existsSync(w.cwd))).toBe(true);
  f.script.edit = async worker => edit(worker);
  const result = await f.restart();
  expect(result.phase).toBe("delivered");
  expect(result.integrated.map(item => item.id).sort()).toEqual(["A", "B"]);
}, 20_000);

for (const reason of ["conflicting edit", "failed combined check"]) {
  test(reason + " gets one merger attempt, then keeps the checked commit for an explicit retry", async () => {
    using f = scenario();
    const first = Promise.withResolvers<void>();
    f.script.advanced = () => first.resolve();
    f.script.edit = async worker => {
      if (worker.id === "A") return edit(worker);
      if (worker.parent !== f.base) return; // Claims success without resolving anything.
      await first.promise;
      if (reason === "conflicting edit") writeFileSync(join(worker.cwd, "cancel.js"), "export const cancel = () => ({ renew: false });");
      else writeFileSync(join(worker.cwd, "undo.js"), "export const undo = s => s;");
    };
    const blocked = await f.build();
    expect(blocked.phase).toBe("blocked");
    expect(blocked.message).toContain(reason === "conflicting edit" ? "conflict markers" : "Check failed");
    const a = f.git("rev-parse", f.app.branch);
    expect(blocked.integrated).toEqual([{ id: "A", commit: a }]);
    expect(f.reviews).toHaveLength(0);
    expect(f.workers.map(w => w.parent)).toEqual([f.base, f.base, a]);
    expect(f.activity.at(-1)).toMatchObject({ ticketId: "B", recovery: "merge", outcomes: [{ status: "failed" }] });
    const checked = blocked.prepared![0].candidate;
    f.git("gc", "--prune=now", "--quiet");
    f.script.edit = async worker => {
      if (reason === "conflicting edit") edit({ ...worker, id: "A" });
      edit(worker);
    };
    const result = await f.restart();
    expect(result.phase).toBe("delivered");
    expect(result.integrated[1].worker?.commit).toBe(checked);
    expect(f.workers.slice(3)).toMatchObject([{ id: "B", parent: a }]);
    expect(f.git("rev-parse", f.app.branch + "^")).toBe(a);
  }, 20_000);
}
