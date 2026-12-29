import { expect, test } from "bun:test";
import { reviewerRollout } from "./reviewer-rollout.ts";

test("promoting the standalone reviewer to delivery leaves earlier processes pinned", async () => {
  const { a, b, standaloneA, standaloneB, baseline, paused, candidate, resumed, fresh } = await reviewerRollout();
  expect(a).not.toBe(b);
  expect(standaloneA.graph).toMatch(/^sha256:/);
  expect(baseline.graph).toMatch(/^sha256:/);
  expect(standaloneA.graph).toBe(standaloneB.graph);
  expect(standaloneA.graph).not.toBe(baseline.graph);
  expect(standaloneA.composition).not.toBe(standaloneB.composition);
  expect(baseline.composition).not.toBe(candidate.composition);

  expect(baseline.input).toMatch(/^sha256:/);
  expect(standaloneA.usage.peakContext).toBeGreaterThan(0);
  expect(standaloneA.usage.calls).toBe(1);
  expect(baseline.usage.calls).toBeGreaterThan(standaloneA.usage.calls);
  expect(baseline.usage.peakContext).toBeLessThan(baseline.usage.tokens);
  for (const run of [standaloneA, baseline, resumed]) {
    expect(run).toMatchObject({ reviewer: a, input: baseline.input, decision: "approve", evidence: "7" });
  }
  for (const run of [standaloneB, candidate, fresh]) {
    expect(run).toMatchObject({
      reviewer: b, input: baseline.input, decision: "changes_requested", evidence: "Expected 007, got 7.",
    });
  }
  expect(baseline.worker).toMatch(/^sha256:/);
  for (const run of [candidate, resumed, fresh]) {
    expect(run).toMatchObject({ graph: baseline.graph, worker: baseline.worker });
  }
  expect(paused).toMatchObject({ label: "delivery", revision: 1, composition: baseline.composition });
  expect(resumed).toMatchObject({ revision: 1, process: paused.process, composition: paused.composition, outcome: "reviewed" });
  expect(fresh).toMatchObject({ revision: 2, composition: candidate.composition, outcome: "changes_requested" });
  expect(fresh.process).not.toBe(paused.process);
}, 30_000);
