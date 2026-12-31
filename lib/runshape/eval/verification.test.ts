import { expect, test } from "bun:test";
import { verificationReport, type VerificationRun } from "./index.ts";

const suite = { release: "done", stop: "blocked" };
const release: VerificationRun = {
  verifier: "v1", graph: "g1", composition: "c1", environment: "e1",
  scenario: "release", reference: "run1", outcome: "done", conforms: true,
};
const stop = { ...release, scenario: "stop", reference: "run2", outcome: "blocked" };

test("a correct stop counts, a wrong outcome or deviation rejects the whole composition", () => {
  const report = verificationReport(suite, [stop, release]);
  expect(report.decision).toBe("accept");
  expect(report.scenarios.map(s => s.reference)).toEqual(["run1", "run2"]);
  expect(verificationReport(suite, [release, { ...stop, outcome: "done" }]).decision).toBe("reject");
  expect(verificationReport(suite, [release, { ...stop, conforms: false }]).decision).toBe("reject");
});

test("no decision from missing, extra, duplicate or reused executions", () => {
  expect(() => verificationReport({}, [])).toThrow();
  for (const runs of [[release], [release, stop, stop], [release, { ...stop, scenario: "other" }],
    [release, { ...stop, scenario: "release" }], [release, { ...stop, reference: release.reference }]]) {
    expect(() => verificationReport(suite, runs)).toThrow();
  }
});

test("the verifier, graph, composition and environment must be known and consistent", () => {
  for (const key of ["verifier", "graph", "composition", "environment"]) {
    expect(() => verificationReport(suite, [release, { ...stop, [key]: "other" }])).toThrow("Mixed");
    expect(() => verificationReport(suite, [{ ...release, [key]: "" }, stop])).toThrow("Missing");
  }
});
