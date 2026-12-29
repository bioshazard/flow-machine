import { expect, test } from "bun:test";
import { digest, memoryRegistry } from "../../lib/runshape/core/index.ts";
import { experiment } from "./experiment.ts";

// Allow for six independent delivery runs, each with its own Git repository and SQLite store.
test("adding a padded ID catches a reviewer-approved regression and triggers rollback", async () => {
  const registry = memoryRegistry();
  const plain = await experiment({ plainOnly: true });
  expect(plain.manifest.dataset).toEqual([{ name: "plain", input: "42" }]);
  expect(plain.control).toMatchObject({ passed: 1, failed: 0, evidence: { decision: "accept" } });
  const a = registry.publish(plain.control.composition, plain.id);
  const b = registry.publish(plain.candidate.composition, plain.id);
  registry.move("rollout", 0, b, "test", "baseline");
  expect(registry.move("rollout", 1, a, "test", "Passed plain ID", plain.control.evidence))
    .toMatchObject({ composition: a, decision: "promotion" });
  const pinned = registry.start("before", { label: "rollout" });

  const { id, manifest, control, candidate } = await experiment();
  expect(id).toBe(digest(manifest));
  expect(id).not.toBe(plain.id);
  expect(manifest.dataset).toEqual([...plain.manifest.dataset, { name: "padded", input: "007" }]);
  expect(manifest.compositions).toEqual(plain.manifest.compositions);
  expect(manifest.evaluator).toBe(plain.manifest.evaluator);
  expect(control.evidence.reference).not.toBe(plain.control.evidence.reference);
  expect(manifest.compositions.control).not.toBe(manifest.compositions.candidate);
  expect(control).toMatchObject({ passed: 1, failed: 1, falseApprovals: 1, evidence: { decision: "reject" } });
  expect(candidate).toMatchObject({ passed: 2, failed: 0, falseApprovals: 0, evidence: { decision: "accept" } });
  expect(control.trials[1]).toMatchObject({ approved: true, expected: "007\n", actual: "7\n", verified: false });
  expect(candidate.trials[1]).toMatchObject({ approved: true, actual: "007\n", verified: true });
  expect(control.trials.map(t => t.base)).toEqual(candidate.trials.map(t => t.base));
  expect(control.trials[0].patch).toBe(candidate.trials[0].patch);

  const processes = new Set<string>();
  for (const [arm, result] of Object.entries({ control, candidate })) {
    const { evidence, trials } = result;
    expect(result.blocked).toBe(0);
    expect(result.workerFailures).toBe(0);
    expect(registry.publish(result.composition, id)).toBe(evidence.composition);
    expect(evidence.reference).toBe(digest({ id, trials }));
    expect(evidence.evaluator).toBe(manifest.evaluator);
    expect(result.tokens).toBeGreaterThan(0);
    expect(result.tokens).toBe(trials.reduce((sum, t) => sum + t.tokens.worker + t.tokens.reviewer, 0));
    expect(result.totals.peakContext).toBe(Math.max(...trials.map(t => t.usage.peakContext!)));
    for (const key of ["input", "cacheRead", "output"] as const) {
      expect(result.totals[key]).toBe(trials.reduce((sum, t) => sum + t.usage[key], 0));
    }
    for (const { pin, runs, name } of trials) {
      expect(pin.composition).toBe(evidence.composition);
      expect(pin.assignment).toBe(digest({ id, arm, name }));
      expect(runs.length).toBeGreaterThan(0);
      processes.add(pin.process);
    }
  }
  expect(processes.size).toBe(4);
  expect(registry.rollback("rollout", 2, b, "test", "Lost leading zeroes", control.evidence))
    .toMatchObject({ previous: a, composition: b, decision: "rollback", evidence: control.evidence });
  expect(registry.resume(pinned.process)).toMatchObject({ composition: a, revision: 2 });
  expect(registry.start("after", { label: "rollout" })).toMatchObject({ composition: b, revision: 3 });

  registry.move("demo", 0, control.evidence.composition, "test", "baseline");
  expect(registry.move("demo", 1, candidate.evidence.composition, "test", "verified", candidate.evidence))
    .toMatchObject({ composition: manifest.compositions.candidate, decision: "promotion" });
}, 90_000);
