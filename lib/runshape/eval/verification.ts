// One completed scenario. The verifier owns the meaning of conformance.
// A search over a model cannot supply an execution reference or outcome.
export type VerificationRun = {
  verifier: string;
  graph: string;
  composition: string;
  environment: string;
  scenario: string;
  reference: string;
  outcome: string;
  conforms: boolean;
};

export type VerificationReport = ReturnType<typeof verificationReport>;

function present(value: string) {
  return typeof value === "string" && value.trim().length > 0;
}

// Incomplete or mixed evidence cannot make a decision. A complete run can
// follow all the rules and still return the wrong outcome for its scenario.
export function verificationReport(expected: Readonly<Record<string, string>>, runs: readonly VerificationRun[]) {
  const entries = Object.entries(expected);
  if (!entries.length || runs.length !== entries.length) throw new Error("Expected a full verification suite.");
  const { verifier, graph, composition, environment } = runs[0];
  if (![verifier, graph, composition, environment].every(present)) throw new Error("Missing verification identity.");
  const byName = new Map<string, VerificationRun>();
  const references = new Set<string>();
  for (const run of runs) {
    if (run.verifier !== verifier || run.graph !== graph || run.composition !== composition || run.environment !== environment) {
      throw new Error("Mixed verification identities.");
    }
    if (!present(run.reference) || references.has(run.reference) || byName.has(run.scenario)) {
      throw new Error("Expected distinct scenarios and execution references.");
    }
    references.add(run.reference);
    byName.set(run.scenario, run);
  }
  const scenarios = entries.map(([scenario, target]) => {
    const run = byName.get(scenario);
    if (!run || ![scenario, target, run.outcome].every(present) || typeof run.conforms !== "boolean") {
      throw new Error("Missing or invalid scenario result.");
    }
    const { reference, outcome, conforms } = run;
    return { scenario, reference, expected: target, outcome, conforms };
  });
  const decision: "accept" | "reject" = scenarios.every(s => s.conforms && s.outcome === s.expected) ? "accept" : "reject";
  return { verifier, graph, composition, environment, scenarios, decision };
}
