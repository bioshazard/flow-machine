import { expect, test } from "bun:test";
import { recoverInterrupted, type Trace } from "./recovery.ts";

test("interruption counts only the last run's observed usage and identifies open spans", () => {
  const events: Trace[] = [
    { run: "previous", at: 1, type: "run.start" },
    { run: "previous", at: 2, type: "turn", tokens: 100 },
    { run: "previous", at: 3, type: "run.end" },
    { run: "current", at: 4, type: "run.start", previous: "previous" },
    { run: "current", at: 5, type: "transition" },
    { run: "current", at: 6, type: "harness.start", invocation: "a" },
    { run: "current", at: 7, type: "call.start", invocation: "a", call: "one" },
    { run: "current", at: 8, type: "turn", invocation: "a", tokens: 5 },
    { run: "current", at: 9, type: "call.end", invocation: "a", call: "one", tokens: 5 },
    { run: "current", at: 10, type: "artifact", invocation: "a" },
    { run: "current", at: 11, type: "harness.end", invocation: "a", tokens: 5 },
    { run: "current", at: 12, type: "harness.start", invocation: "b" },
    { run: "current", at: 13, type: "turn", invocation: "b", tokens: 2 },
    { run: "current", at: 14, type: "tool", invocation: "b" },
    { run: "current", at: 15, type: "call.start", invocation: "b", call: "two", input: "private" },
  ];
  const end = recoverInterrupted(events, 90)!;
  expect(end).toEqual({
    run: "current", at: 90, type: "run.end", status: "interrupted", partial: true, lastObservedAt: 15,
    transitions: 1, artifacts: 1, tokens: 7, toolCalls: 1,
    unfinishedInvocations: ["b"], unfinishedCalls: [{ invocation: "b", call: "two" }],
  });
  expect(recoverInterrupted([...events, end], 100)).toBeUndefined();
});

test("recovery requires an open root, even when the last event is a late observation", () => {
  const start = { run: "r", at: 1, type: "run.start" };
  const end = { run: "r", at: 2, type: "run.end" };
  const late = { run: "r", at: 3, type: "turn", tokens: 1 };
  expect(recoverInterrupted([], 4)).toBeUndefined();
  expect(recoverInterrupted([late], 4)).toBeUndefined();
  expect(recoverInterrupted([start, end, late], 4)).toBeUndefined();
  expect(recoverInterrupted([start], 4)).toMatchObject({
    partial: true, tokens: 0, toolCalls: 0, transitions: 0, artifacts: 0,
    unfinishedInvocations: [], unfinishedCalls: [],
  });
});
