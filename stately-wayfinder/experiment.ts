import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { digest, memoryRegistry, type Evidence } from "../lib/runshape/core/index.ts";
import { verificationReport, type VerificationReport, type VerificationRun } from "../lib/runshape/eval/index.ts";
import { sourceTree } from "../lib/runshape/source/index.ts";
import type { Tuning } from "../wayfinder/release.ts";
import type { Scenario } from "./contract.ts";
import { definition, record } from "./record.ts";
import { inspect, outcomes, search, unsafe } from "./verify.ts";

const baseline = { reasoning: { specReview: "high" } } as const;
const candidate = { reasoning: { specReview: "low" } } as const;
const scenarios = Object.keys(outcomes) as Scenario[];

// Keep the measurement method independent of either composition under test.
const verifier = digest({
  ...sourceTree(import.meta.dir).executable(resolve(import.meta.dir, "verify.ts"), []),
  policy: readFileSync(resolve(import.meta.dir, "../lib/runshape/eval/verification.ts"), "utf8"),
  recorder: readFileSync(resolve(import.meta.dir, "record.ts"), "utf8"),
  fixture: readFileSync(resolve(import.meta.dir, "../wayfinder/test/subscriptions.ts"), "utf8"),
});

async function observe(scenario: Scenario, tuning: Tuning, fault?: "save-starts-build") {
  const recording = await record(scenario, tuning, fault);
  const { composition, graph, environment, reference, observations } = recording;
  const end = observations.at(-1);
  if (end?.kind !== "returned") throw new Error("Missing terminal observation.");
  const { conforms, deviation } = await inspect(recording);
  const run = { verifier, composition, graph, environment, scenario, reference, outcome: end.outcome, conforms };
  return { run, deviation };
}

async function exercise(tuning: Tuning) {
  const runs: VerificationRun[] = [];
  for (const scenario of scenarios) runs.push((await observe(scenario, tuning)).run);
  return runs;
}

// Each rehearsal starts on the same label in a fresh, disposable registry.
function promote(current: VerificationReport, next: VerificationReport) {
  const registry = memoryRegistry();
  const from = registry.publish(definition(baseline), "baseline");
  const to = registry.publish(definition(candidate), "candidate");
  if (current.decision !== "accept" || current.composition !== from || next.composition !== to ||
      current.environment !== next.environment || current.graph !== next.graph || current.verifier !== next.verifier) {
    throw new Error("Expected a passing baseline and comparable runs of the published compositions.");
  }
  registry.move("stable", 0, from, "experiment", "Start on the baseline");
  const evidence: Evidence = {
    composition: to, evaluator: next.verifier, decision: next.decision,
    scope: "terminal_process", reference: digest(next), evaluatedAt: Date.now(),
  };
  try {
    registry.move("stable", 1, to, "experiment", "Change spec review effort", evidence);
  } catch (error) {
    if (registry.audit("stable").at(-1)?.decision !== "rejection") throw error;
  }
  return { label: registry.label("stable")!, event: registry.audit("stable").at(-1)! };
}

export async function compare() {
  const rules = [];
  for (const [rule, violates] of Object.entries(unsafe)) {
    const { reachable, complete } = await search(violates);
    if (reachable || !complete) throw new Error("Could not rule out " + rule);
    rules.push({ rule, reachable, complete });
  }
  const high = verificationReport(outcomes, await exercise(baseline));
  const lowRuns = await exercise(candidate);
  const low = verificationReport(outcomes, lowRuns);
  const rollout = promote(high, low);

  // Re-run only the save request through a deliberately broken host.
  const fault = "save-starts-build";
  const { run, deviation } = await observe("resume", candidate, fault);
  const rerun = lowRuns.map(r => r.scenario === "resume" ? run : r);
  const report = { ...verificationReport(outcomes, rerun), fault };
  const control = { deviation, report, ...promote(high, report) };
  return { model: { verifier, rules }, high, low, rollout, control };
}

if (import.meta.main) {
  const result = await compare();
  const { model, high, low, rollout, control } = result;
  if (process.argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`Model · ${model.rules.length} unsafe states unreachable within the search bounds`);
    for (const [effort, report] of Object.entries({ high, low })) {
      const passed = report.scenarios.filter(s => s.conforms && s.outcome === s.expected);
      console.log(`Spec review ${effort} · ${passed.length}/${report.scenarios.length} scripted cases passed`);
    }
    console.log(`Clean host · ${rollout.event.decision} · stable revision ${rollout.label.revision}`);
    console.log(`Faulty host built on save · ${control.event.decision} · stable revision ${control.label.revision}`);
  }
  if (rollout.event.decision !== "promotion" || control.event.decision !== "rejection") process.exitCode = 1;
}
