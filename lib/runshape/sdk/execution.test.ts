import { expect, test } from "bun:test";
import { executionScope } from "./index.ts";

test("a background step stays cancellable by the prompt until the machine accepts it", async () => {
  const caller = new AbortController();
  const scope = executionScope<object>(() => { throw new Error("Unexpected start"); });
  const preflight = Promise.withResolvers<void>();
  const run = scope.run("background", caller.signal, async (signal, control) => {
    await preflight.promise;
    expect(signal.aborted).toBe(true);
    control!.started();
    return {};
  });
  caller.abort(new Error("Cancelled preflight"));
  preflight.resolve();
  await expect(run).rejects.toThrow("Cancelled preflight");
  expect(scope.running).toBe(false);
});

test("the same work can join a turn or outlive it without changing the worker", async () => {
  const reports: unknown[] = [];
  const done = Promise.withResolvers<void>();
  const scope = executionScope<object>(() => result => { reports.push(result); done.resolve(); });
  const caller = new AbortController();
  const release = Promise.withResolvers<void>();
  const run = (lifetime: "foreground" | "background") => scope.run(lifetime, caller.signal, async (signal, control) => {
    control?.started();
    control?.started();
    if (control) await release.promise;
    signal.throwIfAborted();
    return { paused: !!control?.pausing };
  });
  expect(await run("foreground")).toEqual({ paused: false });
  expect(await run("background")).toBeUndefined();
  await expect(run("background")).rejects.toThrow("already running");
  caller.abort();
  expect(scope.running).toBe(true);
  scope.pause();
  release.resolve();
  await done.promise;
  expect(scope.running).toBe(false);
  expect(reports).toEqual([{ status: "completed", value: { paused: true } }]);
});

test("preflight errors reject the caller and detached failures report once to their owner", async () => {
  const report = Promise.withResolvers<unknown>();
  const scope = executionScope<object>(() => report.resolve);
  const signal = new AbortController().signal;
  await expect(scope.run("background", signal, async () => { throw new Error("Rejected"); })).rejects.toThrow("Rejected");
  await scope.run("background", signal, async (_, control) => {
    control!.started();
    throw new Error("Late failure");
  });
  expect(await report.promise).toEqual({ status: "failed" });
  expect(scope.running).toBe(false);
});
