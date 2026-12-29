import { expect, test } from "bun:test";
import type { Trace } from "../sdk/index.ts";
import { measureTrace } from "./index.ts";

const start = { run: "a", at: 1, type: "run.start", process: "p" };
const worker = { ...start, type: "harness.start", invocation: "one", slot: "worker" };
const turn = { ...worker, type: "turn", tokens: 10, breakdown: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } };
const end = { ...start, type: "run.end", tokens: 10 };

test("count turns once across overlapping jobs, a retry and a second command", () => {
  const tool = { ...worker, type: "call.start", call: "check", kind: "tool", name: "check" };
  const trace: Trace[] = [
    start, worker, tool, { ...worker, invocation: "two" }, { ...turn, invocation: "two" },
    { ...tool, type: "call.end", status: "failed" }, turn, turn, { ...end, tokens: 30 },
    { ...start, run: "b" }, { ...worker, run: "b", invocation: "three" },
    { ...turn, run: "b", invocation: "three" }, { ...end, run: "b" },
  ];
  const result = measureTrace(trace);
  expect(result.peakContext).toBeNull();
  expect(result).toMatchObject({ calls: 4, tokens: 40, input: 4, output: 8, cacheRead: 12, cacheWrite: 16 });
  expect(result.jobs.map(j => [j.slot, j.calls, j.initialCacheRead, j.tools])).toEqual([
    ["worker", 2, 3, [{ name: "check", status: "failed" }]], ["worker", 1, 3, []], ["worker", 1, 3, []],
  ]);
});

test("context peaks are maxima per job and trial, independent of metered spend", () => {
  const measured = { ...turn, contextUsed: 6, contextSize: 10 };
  const result = measureTrace([
    start, worker, measured, { ...worker, invocation: "two" },
    { ...measured, invocation: "two", contextUsed: 8, contextSize: 128 },
    { ...measured, contextUsed: 3 }, { ...end, tokens: 30 },
    { ...start, run: "b" }, { ...worker, run: "b", invocation: "three" },
    { ...measured, run: "b", invocation: "three", contextUsed: 0 }, { ...end, run: "b" },
  ]);
  expect(result.jobs.map(j => j.peakContext)).toEqual([6, 8, 0]);
  expect(result.peakContext).toBe(8);
  expect(result.tokens).toBe(40);
});

test("partial window telemetry preserves spend and leaves only affected peaks unknown", () => {
  const measured = { ...turn, contextUsed: 5, contextSize: 10 };
  for (const missing of [turn, { ...turn, contextUsed: 3 }, { ...measured, contextSize: 4 },
    { ...measured, contextUsed: -1 }, { ...measured, contextUsed: 1.5 }, { ...measured, contextSize: 2 ** 53 }]) {
    const result = measureTrace([
      start, worker, measured, missing, measured, { ...worker, invocation: "two" },
      { ...measured, invocation: "two" }, { ...end, tokens: 40 },
    ]);
    expect(result.peakContext).toBeNull();
    expect(result.jobs.map(j => j.peakContext)).toEqual([null, 5]);
    expect(result.tokens).toBe(40);
  }
});

test("unattributed, incomplete and inconsistent usage cannot yield a cheap result", () => {
  for (const events of [
    [], [start, turn, end], [start, worker, turn], [start, worker, turn, { ...end, partial: true }],
    [start, worker, { ...turn, breakdown: undefined }, end], [start, worker, { ...turn, tokens: 9 }, end],
    [start, worker, turn, turn, end],
  ]) expect(() => measureTrace(events)).toThrow();
});
