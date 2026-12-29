// Explicit live benchmark. Only the disposable subscription fixture is eligible for automatic approval.
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { codexModelSizes, workflowProfile } from "../../lib/index.ts";
import { digest, harnessId } from "../../lib/runshape/core/index.ts";
import { measureTrace } from "../../lib/runshape/eval/index.ts";
import { sqliteRegistry } from "../../lib/runshape/sqlite/index.ts";
import { traceSegments } from "../adapters/sqlite.ts";
import type { State, Command } from "../application/ports.ts";
import { open, workflowModel } from "../compose.ts";
import { profile, profiles, type Profile } from "../recipes.ts";
import type { Tuning } from "../release.ts";
import { verify } from "./benchmark.ts";
import { benchmarkProject, comparison } from "./subscriptions.ts";

const request = "I want customers to be able to cancel automatic renewal and change their minds before their paid period ends. What should we settle before building that in this library?";
const answer = "Yes, exactly. Export cancel(s) to set renew to false regardless of time, including at and after expiry, and undo(s, now) to restore renew only for a cancelled subscription while now < paidUntil. At expiry and later, undo leaves it cancelled. Repeats and undo on an already renewing subscription preserve values. Object identity does not matter. Use plain immutable data, preserve unrelated fields, leave active and paidUntil alone. Assume valid inputs. No UI, external systems, plan changes or new dependencies. Test through the exported functions in check.js, including before, at and after expiry. I'd like two separately verifiable tickets in order, first scheduling cancellation and then undoing that cancellation, dependent on the first. Please show the spec and ticket breakdown for review.";

function arm(label: string) {
  if (label === "sol" || label === "mixed" || label === "luna-medium" || label === "luna-xhigh") return label;
  throw new Error("Expected sol, mixed, luna-medium or luna-xhigh.");
}

async function trial(context: Profile, routing?: ReturnType<typeof arm>) {
  using p = benchmarkProject();
  const name = routing ?? context;
  const model = !routing || routing === "sol" ? "gpt-6.2-sol" : workflowModel;
  // Preserve the experiment's unkeyed control as production defaults change.
  const tuning: Tuning = { ...comparison, profile: context, implementCache: profiles[context].cache ? "process" : "default" };
  if (routing === "luna-medium" || routing === "luna-xhigh") {
    tuning.sizes = { ...comparison.sizes, implement: "small" };
    tuning.reasoning = { ...comparison.reasoning, implement: routing === "luna-medium" ? "medium" : "xhigh" };
  }
  const check = [Bun.which("node")!, "--permission", "--allow-fs-read=.", "check.js"];
  const start = () => open({ repo: p.repo, dir: p.dir, check, id: "trial", model, modelSizes: workflowProfile(),
    tuning, progress: text => console.error(name, text) });
  let replies = 0;
  async function turn(command: Command) {
    const app = start();
    if (command.type === "say") replies++;
    try { return await app.turn(command, AbortSignal.timeout(300_000)); }
    finally { await app.close(); }
  }
  let failure: string | undefined;
  let stage = "interview";
  const before = performance.now();
  try {
    const first = await turn({ type: "say", text: request });
    assert.equal(first.phase, "question");
    stage = "testing";
    const tests = await turn({ type: "say", text: answer });
    assert.ok(tests.phase === "testing" && tests.testingId, tests.message);
    stage = "proposal";
    const draft = await turn({ type: "confirmTesting", id: tests.testingId });
    assert.ok(draft.phase === "approval" && draft.revision && draft.tickets?.length === 2, draft.message);
    stage = "approval";
    const revision = draft.revision;
    assert.equal((await turn({ type: "approve", revision, build: false })).phase, "planned");
    assert.equal(p.git("branch", "--list"), "* main");
    stage = "delivery";
    const final = await turn({ type: "approve", revision, build: true });
    if (final.phase !== "delivered") throw new Error(final.message);
  } catch (error) {
    // Keep provider and fixture details out of the shareable measurements.
    console.error(name, stage, error instanceof Error ? error.message : "Trial failed");
    failure = stage;
  }
  const seconds = Math.round((performance.now() - before) / 100) / 10;
  const path = Array.from(new Bun.Glob("flow-machine/wayfinder/*/efforts.sqlite").scanSync({cwd: p.dir, absolute:true}))[0];
  const db = new Database(path, { strict: true });
  try {
    const row = db.query<{ state: string; process: string }, []>("SELECT * FROM effort").get()!;
    const state: State = JSON.parse(row.state);
    const registry = sqliteRegistry(db);
    const pin = registry.resume(row.process);
    const composition = registry.load(pin.composition);
    const trace = traceSegments(db, row.process);
    if (!failure) {
      try { await verify(p.repo, state); }
      catch (error) {
        console.error(name, "verification", error instanceof Error ? error.message : "Verification failed");
        failure = error instanceof Error && error.stack?.match(/benchmark\.ts:\d+/)?.[0] || "verification";
      }
    }
    const { jobs, ...usage } = measureTrace(trace);
    const resolved = Object.fromEntries(Object.entries(composition.bindings).map(([slot, h]) => {
      assert.ok(typeof h.model !== "string" && h.model.selection === "size");
      return [slot, model === workflowModel ? codexModelSizes[h.model.size] : model];
    }));
    // measureTrace returns jobs in invocation order, including concurrent reviews.
    const starts = trace.filter(e => e.type === "harness.start");
    const runs = jobs.map(({ tools, ...job }, i) => {
      const start = starts[i];
      const end = trace.find(e => e.type === "harness.end" && e.invocation === start.invocation);
      assert.ok(end && start.slot === job.slot && start.model === resolved[job.slot]);
      const loads = tools.filter(t => t.name === "load_skill");
      return {
        ...job, model: start.model, reasoning: start.reasoning ?? composition.bindings[job.slot].reasoning,
        wallMs: end.at - start.at, status: end.status, checks: tools.filter(t => t.name === "check").map(t => t.status),
        skillAttempts: loads.length, skillLoads: loads.filter(t => t.status === "completed").length,
      };
    });
    const workers = runs.filter(r => r.slot === "implement");
    const redGreen = workers.length >= 2 && workers.every(({ checks }) =>
      checks.includes("failed") && checks.at(-1) === "completed");
    return { name, context, routing, model: model === workflowModel ? digest(resolved) : model, resolved,
      workload: digest([p.git("rev-parse", "main^{tree}"), request, answer]), replies,
      graph: digest(composition.graph), composition: pin.composition,
      harnesses: Object.fromEntries(Object.entries(composition.bindings).map(([k,v]) => [k,harnessId(v)])),
      verifier: digest([readFileSync(join(import.meta.dir, "benchmark.ts"), "utf8"), check.slice(1)]),
      seconds, ...usage,
      verified: !failure, redGreen, failure, runs };
  } finally { db.close(); }
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const trials = args[0] === "--routing"
    ? args.slice(2).map(label => ({ context: profile(args[1]), routing: arm(label) } as const))
    : args.map(value => ({ context: profile(value), routing: undefined }));
  if (!trials.length) throw new Error("Pass profiles or --routing PROFILE ARM... This uses live model tokens.");
  for (const { context, routing } of trials) {
    const result = await trial(context, routing);
    console.log(JSON.stringify(result));
    if (!result.verified) process.exitCode = 1;
  }
}
