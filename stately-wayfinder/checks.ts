import { expect, test } from "bun:test";
import { wayfinder } from "./machine.ts";
import { digest, harnessId } from "../lib/runshape/core/index.ts";
import { compare } from "./experiment.ts";
import { definition, record } from "./record.ts";
import { inspect, outcomes, search, unsafe } from "./verify.ts";

for (const [rule, violates] of Object.entries(unsafe)) {
  test("unreachable · " + rule, async () => {
    expect(await search(violates)).toMatchObject({ reachable: false, complete: true });
  });
}

test("approved delivery, stale rejection and failed repair are reachable", async () => {
  for (const end of ["delivered", "rejected", "blocked"]) expect((await search(end)).reachable).toBe(true);
});

test("removing the approval guard exposes a one-step counterexample", async () => {
  const mutant = wayfinder.provide({ guards: { authorized: () => true } });
  const leak = await search(unsafe["implementation without current build approval"], mutant);
  expect(leak.reachable).toBe(true);
  expect(leak.witness).toEqual([{ type: "approval", revision: "current", build: false }]);
});

test("checking only the build flag permits a superseded revision", async () => {
  const mutant = wayfinder.provide({ guards: { authorized: ({ context }) => context.request?.build === true } });
  const leak = await search(unsafe["implementation without current build approval"], mutant);
  expect(leak.witness).toEqual([{ type: "approval", revision: "stale", build: true }]);
});

async function conform(run: Parameters<typeof inspect>[0]) {
  const result = await inspect(run);
  if (!result.conforms) throw new Error("Wayfinder deviation: " + JSON.stringify(result.deviation ?? result.status));
}

for (const scenario of Object.keys(outcomes) as (keyof typeof outcomes)[]) {
  test("Wayfinder · " + scenario, async () => {
    const run = await record(scenario);
    expect(run.observations.at(-1)).toMatchObject({ kind: "returned", outcome: outcomes[scenario] });
    await conform(run);

    if (scenario === "repair" || scenario === "blocked") {
      const checks = run.observations.filter(o => o.kind === "check");
      expect(checks.map(o => o.passed)).toEqual([false, scenario === "repair"]);
      expect(checks[0].head).not.toBe(checks[1].head);
    }
    if (scenario === "resume") {
      expect(run.observations.slice(0, 3).map(o => o.kind)).toEqual(["approval", "planned", "approval"]);
      const withoutConsent = run.observations.toSpliced(2, 1);
      await expect(conform({ ...run, observations: withoutConsent })).rejects.toThrow("ignored-event");
    }
    if (scenario === "deliver") {
      const facts = run.observations;
      // Neither reviewer has to start first.
      const reviews = facts.filter(o => o.kind === "review").reverse();
      await conform({ ...run, observations: facts.map(o => o.kind === "review" ? reviews.shift()! : o) });
      const skipped = facts.filter(o => o.kind !== "check");
      const stale = facts.map(o => o.kind === "review" ? { ...o, head: "other" } : o);
      const duplicate = facts.map(o => o.kind === "review" ? { ...o, axis: "spec" as const } : o);
      const moved = facts.map(o => o.kind === "returned" ? { ...o, head: "other" } : o);
      for (const observations of [skipped, stale, duplicate, moved, facts.slice(0, -1), facts.slice(0, 2)]) {
        await expect(conform({ ...run, observations })).rejects.toThrow("Wayfinder deviation");
      }
    }
  });
}

test("only the spec reviewer changes between releases", () => {
  const high = definition({ reasoning: { specReview: "high" } });
  const low = definition({ reasoning: { specReview: "low" } });
  expect(Object.keys(high.bindings).filter(key =>
    harnessId(high.bindings[key]) !== harnessId(low.bindings[key]))).toEqual(["specReview"]);
  expect(low.bindings.specReview).toEqual({ ...high.bindings.specReview, reasoning: "low" });
});

test("the same delivered outcome can promote or reject depending on consent", async () => {
  const { model, high, low, rollout, control } = await compare();
  expect(model.rules).toHaveLength(3);
  expect(high.composition).not.toBe(low.composition);
  for (const report of [high, low, control.report]) {
    expect(report.verifier).toBe(model.verifier);
    expect(report.graph).toBe(high.graph);
    expect(report.environment).toBe(high.environment);
  }
  expect(high.decision).toBe("accept");
  expect(rollout.label).toEqual({ revision: 2, composition: low.composition });
  expect(rollout.event).toMatchObject({ decision: "promotion", evidence: { reference: digest(low) } });
  expect(control.deviation).toMatchObject({ state: "saving", observed: { kind: "implement" } });
  expect(control.report.scenarios.filter(s => !s.conforms)).toMatchObject([
    { scenario: "resume", expected: "delivered", outcome: "delivered" },
  ]);
  expect(control.event).toMatchObject({
    decision: "rejection", composition: low.composition, evidence: { reference: digest(control.report) },
  });
  expect(control.label).toEqual({ revision: 1, composition: high.composition });
}, 120_000);
