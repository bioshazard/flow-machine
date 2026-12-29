import { expect, test } from "bun:test";
import { summarize } from "./routing-cost.ts";

const usage = { input: 1000, cacheRead: 2000, cacheWrite: 1000, output: 1000, tokens: 5000 };
const resolved = { spec: "gpt-6.2-sol", implement: "gpt-6-luna" };
const jobs = (["spec", "implement"] as const).map(slot => ({
  ...usage, slot, reasoning: "medium", model: resolved[slot], calls: 1, wallMs: 1500, status: "completed",
}));
const row = {
  routing: "mixed", context: "keyed", graph: "graph", workload: "cart", verifier: "test",
  composition: "pin", model: "mapping", resolved, verified: true, redGreen: true, seconds: 6,
  runs: jobs, calls: 2, input: 2000, cacheRead: 4000, cacheWrite: 2000, output: 2000, tokens: 10000,
};
const failed = { ...row, ...usage, verified: false, redGreen: false, seconds: 2,
  calls: 1, runs: [{ ...jobs[0], status: "failed" }] };
const jsonl = (...rows: unknown[]) => rows.map(r => JSON.stringify(r)).join("\n");

test("prices each job at its own catalog rates and charges failed attempts to verified deliveries", () => {
  const [mixed, other] = summarize(jsonl(row, failed, { ...failed, routing: "other", composition: "other" }));
  expect(mixed).toMatchObject({ attempts: 2, verified: 1, redGreen: 1, meanSeconds: 4, meanVerifiedSeconds: 6,
    workers: 1, workerSeconds: 1.5, failedJobs: 1, unmeteredJobs: 0 });
  const usd = (2 * (2 + 0.2 + 2.5 + 10) + (0.1 + 0.02 + 0.125 + 0.5)) / 1000;
  expect(mixed.usdPerVerified).toBeCloseTo(usd, 10);
  expect(mixed.usdPerAttempt).toBeCloseTo(usd / 2, 10);
  expect(other.usdPerVerified).toBeNull();
  expect(other.usdPerAttempt).toBeCloseTo(0.0147, 10);
});

test("an unmetered failure prevents treating the full arm as priced", () => {
  const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, tokens: 0 };
  const [result] = summarize(jsonl(row, { ...failed, ...zero, runs: [{ ...failed.runs[0], ...zero }] }));
  expect(result).toMatchObject({ attempts: 2, verified: 1, unmeteredJobs: 1, usdPerAttempt: null, usdPerVerified: null });
  expect(result.meteredUsd).toBeGreaterThan(0);
});

test("routing peaks must match the largest measured job across the attempt", () => {
  const runs = jobs.map((job, i) => ({ ...job, peakContext: i ? 1800 : 3200 }));
  const measured = { ...row, runs, peakContext: 3200 };
  expect(summarize(jsonl(measured, measured))[0].totals.peakContext).toBe(3200);
  expect(summarize(jsonl(measured, row))[0].totals.peakContext).toBeNull();
  expect(() => summarize(jsonl({ ...measured, peakContext: 5000 }))).toThrow("peakContext");
  expect(() => summarize(jsonl({ ...measured, runs: jobs }))).toThrow("peakContext");
});

test("rejects incompatible controls, drifting arms and incomplete job attribution", () => {
  for (const key of ["workload", "graph", "context", "verifier"]) {
    expect(() => summarize(jsonl(row, { ...row, routing: "other", [key]: "changed" }))).toThrow(key);
    expect(() => summarize(jsonl({ ...row, [key]: undefined }))).toThrow();
  }
  const changed = { ...row, runs: [{ ...jobs[0], reasoning: "high" }, jobs[1]] };
  expect(() => summarize(jsonl(row, changed))).toThrow("Reasoning changed");
  for (const patch of [{ composition: "changed" }, { model: "changed" }, { runs: [jobs[0]] },
    { resolved: { ...resolved, implement: resolved.spec } }]) {
    expect(() => summarize(jsonl(row, { ...row, ...patch }))).toThrow();
  }
});

test("refuses to apply a per-call tier to a multi-call total", () => {
  const large = { input: 300000, tokens: 304000, calls: 2 };
  expect(() => summarize(jsonl({ ...failed, ...large, runs: [{ ...failed.runs[0], ...large }] }))).toThrow("per-call");
});
