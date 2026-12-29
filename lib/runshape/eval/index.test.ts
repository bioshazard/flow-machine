import { expect, test } from "bun:test";
import { isAttempt, sumUsage, summarizeAttempts, type Attempt } from "./index.ts";

const attempt: Attempt = {
  workload: "translation", model: "model", graph: "graph", composition: "candidate",
  verified: true, input: 5, cacheRead: 2, cacheWrite: 1, output: 1, tokens: 9,
};

test("charge every attempt once and divide by verified outcomes without rounding", () => {
  const failed = { ...attempt, verified: false, input: 7, tokens: 11, alias: "trial" };
  const summary = summarizeAttempts([attempt, failed, { ...attempt, alias: "trial" }]);
  expect(summary).toEqual([{
    workload: "translation", model: "model", graph: "graph", composition: "candidate",
    aliases: ["trial"], attempts: 3, verified: 2,
    totals: { input: 17, cacheRead: 6, cacheWrite: 3, output: 3, tokens: 29, peakContext: null },
    perVerified: { input: 8.5, cacheRead: 3, cacheWrite: 1.5, output: 1.5, tokens: 14.5 },
  }]);
});

test("a failed attempt can set the group peak, which is never divided by deliveries", () => {
  const small = { ...attempt, peakContext: 4 };
  const large = { ...attempt, peakContext: 8, verified: false };
  const rows = [small, large, small];
  const [group] = summarizeAttempts(rows);
  expect(group.totals).toEqual(sumUsage(rows));
  expect(group.totals.peakContext).toBe(8);
  expect(group.perVerified).not.toHaveProperty("peakContext");
  expect(summarizeAttempts([small, attempt, large])[0].totals.peakContext).toBeNull();
  expect(sumUsage([{ ...small, peakContext: null }, large]).peakContext).toBeNull();
});

test("a pre-call failure cannot mask a measured peak", () => {
  const empty = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, tokens: 0, calls: 0, peakContext: null };
  const job = { ...attempt, calls: 1, peakContext: 4 };
  expect(sumUsage([empty, job, empty]).peakContext).toBe(4);
  expect(sumUsage([empty]).peakContext).toBeNull();
  expect(sumUsage([job, { ...empty, calls: 1 }]).peakContext).toBeNull();
});

test("never pool results across verifiers or assume an unknown verifier matches a known one", () => {
  const [unknown, first, second] = summarizeAttempts([
    attempt, { ...attempt, verifier: "first", verified: false }, { ...attempt, verifier: "second" },
  ]);
  expect(unknown).not.toHaveProperty("verifier");
  expect(first).toMatchObject({ verifier: "first", attempts: 1, verified: 0, totals: { tokens: 9 }, perVerified: null });
  expect(second).toMatchObject({ verifier: "second", attempts: 1, perVerified: { tokens: 9 } });
});

test("reject ambiguous identity, invalid usage and unsafe totals", () => {
  for (const invalid of [
    { verifier: " " }, { alias: "" }, { verified: 1 }, { tokens: 8 }, { tokens: 9.5, input: 5.5 },
    { input: 2 ** 53, tokens: 2 ** 53 + 4 }, { peakContext: -1 }, { peakContext: 0.5 }, { peakContext: 2 ** 53 },
  ]) expect(isAttempt({ ...attempt, ...invalid })).toBe(false);
  const large = { ...attempt, input: Number.MAX_SAFE_INTEGER - 4, tokens: Number.MAX_SAFE_INTEGER };
  expect(isAttempt(large)).toBe(true);
  expect(() => summarizeAttempts([large, attempt])).toThrow("safe integer");
});
