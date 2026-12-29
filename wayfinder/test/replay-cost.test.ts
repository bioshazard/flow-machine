import { expect, test } from "bun:test";
import { summarizeReplay } from "./replay-cost.ts";

const a = {
  ticket: "A", parent: "base", workload: "cancel", request: "prompt-a",
  revision: "approval", composition: "release", harness: "worker", verifier: "checks",
  model: "gpt-6-luna", reasoning: "medium", verified: true, redGreen: true, wallMs: 1000, calls: 2,
  input: 1000, cacheRead: 2000, cacheWrite: 1000, output: 1000, tokens: 5000,
};
const b = { ...a, ticket: "B", parent: "canonical-a", workload: "undo", request: "prompt-b", wallMs: 3000 };
const report = (...rows: unknown[]) => summarizeReplay(rows.map(row => JSON.stringify(row)).join("\n"));

test("compares the same jobs by model and effort, charging metered failures", () => {
  const failed = { ...b, verified: false, redGreen: false };
  const [medium, high, sol] = report(a, failed, ...[a, b].map(row => ({ ...row, reasoning: "xhigh" })),
    ...[a, b].map(row => ({ ...row, model: "gpt-6.2-sol", verified: false })));
  expect(medium).toMatchObject({ tickets: { A: 1, B: 1 }, verified: 1, attempts: 2, redGreen: 1,
    calls: 4, meanSeconds: 2, totals: { input: 2000, output: 2000, cacheRead: 4000, cacheWrite: 2000, tokens: 10000 } });
  expect(medium.usdPerVerified).toBeCloseTo(2 * (0.1 + 0.02 + 0.125 + 0.5) / 1000, 10);
  expect(high.usdPerVerified).toBeCloseTo(medium.meteredUsd / 2, 10);
  expect(sol.usdPerVerified).toBeNull();
});

test("a pre-call failure has no request digest and keeps unit cost unknown", () => {
  const early = { ...a, verified: false, redGreen: false, request: null, calls: 0,
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0 };
  expect(report(early, a)[0]).toMatchObject({ attempts: 2, verified: 1, unmeteredJobs: 1, usdPerVerified: null });
  expect(() => report(early, a, { ...a, request: "changed" })).toThrow("Worker input");
  for (const patch of [{ verified: true }, { calls: 1 }, { request: "" }]) {
    expect(() => report({ ...early, ...patch })).toThrow();
  }
});

test("replay peaks include failed calls and stay unknown with legacy measurements", () => {
  const first = { ...a, peakContext: 1800 };
  const failed = { ...b, verified: false, peakContext: 3500 };
  expect(report(first, failed)[0].totals).toMatchObject({
    input: 2000, cacheRead: 4000, output: 2000, tokens: 10000, peakContext: 3500,
  });
  expect(report(first, b)[0].totals.peakContext).toBeNull();
});

test("rejects drift within or across profiles and unbalanced tickets", () => {
  for (const key of ["revision", "composition", "harness", "verifier", "parent", "workload", "request"]) {
    expect(() => report(a, { ...a, reasoning: "high", [key]: "changed" })).toThrow(/different|changed/);
    expect(() => report({ ...a, [key]: undefined })).toThrow();
  }
  expect(() => report(a, { ...b, reasoning: "high" })).toThrow("Uneven ticket mix");
  expect(() => report({ ...a, tokens: 1 })).toThrow();
  expect(() => report()).toThrow();
});
