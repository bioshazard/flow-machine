// A worker turns 007 into 7. Try stricter review on the captured patch before changing delivery.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digest, type Composition } from "../../lib/runshape/core/index.ts";
import type { Trace } from "../../lib/runshape/sdk/index.ts";
import { sqliteRegistry } from "../../lib/runshape/sqlite/index.ts";
import { backlog } from "../granularity-gradient/database.ts";
import type { Item } from "../granularity-gradient/gradient.ts";
import { reviewDefinition, runReview } from "../review/run.ts";
import type { Review, ReviewInput } from "../reviewer/contract.ts";
import { factoryDefinition } from "./definition.ts";
import { exactID, fixture, model, scriptedPi, trialUsage } from "./experiment.ts";
import { runFactory } from "./factory.ts";
import { deliveries } from "./sqlite.ts";

function observed(events: Trace[], review: Review) {
  const run = events.find(e => e.type === "run.start");
  const start = events.find(e => e.type === "harness.start" && e.slot === "review");
  const input = events.find(e => e.type === "input" && e.invocation === start?.invocation);
  if (!run || !start || !input?.digest) throw new Error("Incomplete review trace.");
  return {
    process: run.process, revision: run.revision ?? null, composition: run.composition, graph: run.graph,
    worker: events.find(e => e.type === "harness.start" && e.slot === "implement")?.harness ?? null,
    usage: trialUsage(events),
    reviewer: start.harness, input: input.digest, decision: review.decision, evidence: review.checks[0].evidence,
  };
}

export async function reviewerRollout() {
  const root = mkdtempSync(join(tmpdir(), "reviewer-"));
  const task: Item = {
    id: 1, kind: "ready", status: "active", title: "Export the account ID",
    criteria: ["Copy ID 007 from source.txt to export.txt exactly as text."],
  };
  const { repo, path } = fixture(root, "007\n", task);
  const options = { repo, path, project: "fixture", artifacts: join(root, "runs") };
  const store = deliveries(repo, path, options.project);
  try {
    const registry = sqliteRegistry(store.db);
    const queue = backlog(store.db, options.project);
    const patch = reviewDefinition(model), delivery = factoryDefinition({ worker: model, reviewer: model });
    const bind = (base: Composition, id: string) => ({
      ...base, bindings: { ...base.bindings, review: registry.loadHarness(id) },
    });
    async function standalone(id: string, input: ReviewInput) {
      const events: Trace[] = [];
      const { verdict } = await runReview(input, {
        registry, composition: bind(patch, id), connect: scriptedPi("review"), emit: e => events.push(e),
      });
      return observed(events, verdict);
    }
    async function deliver(target: { label: string } | { composition: Composition } | { resume: string }) {
      const { pin, report } = await runFactory({
        ...options, ...target, connect: scriptedPi(), limits: "resume" in target ? undefined : { maxItems: 1 },
      });
      const job = report.jobs[0];
      if (!job?.review || !job.work?.artifact) throw new Error("Expected a reviewed patch.");
      const input = { item: job.item, diff: readFileSync(job.work.artifact.patch, "utf8") };
      return { pin, input, result: { ...observed(store.trace(pin.process), job.review), outcome: job.outcome } };
    }

    const original = patch.bindings.review;
    const a = registry.publishHarness(original, "format");
    registry.move("delivery", 0, registry.publish(bind(delivery, a), "initial"), "demo", "Baseline");
    const baseline = await deliver({ label: "delivery" });
    const standaloneA = await standalone(a, baseline.input);
    const b = registry.publishHarness({ ...original, instructions: original.instructions + "\n" + exactID }, "exact");
    const standaloneB = await standalone(b, baseline.input);

    // Stop immediately after the durable checkpoint, before the first claim.
    queue.commit({ revision: queue.read().revision, items: [task] });
    const pause = new Error("Paused");
    let pending = "";
    await runFactory({
      ...options, label: "delivery", limits: { maxItems: 1 }, connect: scriptedPi(),
      onStart(id) { pending = id; throw pause; },
    }).catch(error => { if (error !== pause) throw error; });
    const paused = registry.resume(pending);

    // Evaluate B in delivery itself before moving the label.
    const candidate = await deliver({ composition: bind(delivery, b) });
    const result = candidate.result;
    if (!/^\+7$/m.test(baseline.input.diff) || result.input !== baseline.result.input ||
        result.reviewer !== b || result.outcome !== "changes_requested" || result.evidence !== "Expected 007, got 7.") {
      throw new Error("Candidate missed the regression.");
    }
    registry.move("delivery", 1, candidate.pin.composition, "demo", "Caught the lost zeroes", {
      composition: candidate.pin.composition, scope: "terminal_process", decision: "accept", evaluatedAt: Date.now(),
      evaluator: digest(readFileSync(import.meta.path, "utf8")), reference: digest(result),
    });
    const resumed = await deliver({ resume: pending });
    queue.commit({ revision: queue.read().revision, items: [task] });
    const fresh = await deliver({ label: "delivery" });
    return {
      a, b, paused, baseline: baseline.result, standaloneA, standaloneB,
      candidate: result, resumed: resumed.result, fresh: fresh.result,
    };
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const report = await reviewerRollout();
  if (process.argv.includes("--json")) console.log(JSON.stringify(report, null, 2));
  else {
    const { a, b, paused, ...runs } = report;
    console.log(`A delivery paused at revision ${paused.revision} and resumed after promotion. Use --json for full IDs.`);
    console.table(Object.entries(runs).map(([step, run]) => ({
      step, revision: run.revision ?? "-", reviewer: run.reviewer === a ? "A" : run.reviewer === b ? "B" : "?",
      decision: run.decision, evidence: run.evidence, peakContext: run.usage.peakContext,
      input: run.usage.input, cacheRead: run.usage.cacheRead, output: run.usage.output,
    })));
  }
}
