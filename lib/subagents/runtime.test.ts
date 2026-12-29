import { expect, test } from "bun:test";
import { createSubagents, type Child, type Workspaces } from "./runtime.ts";

const workspaces: Workspaces<string, string> = {
  modes: ["memory", "transaction"],
  resolve: (profile, requested) => requested ?? (profile.writes ? "transaction" : "memory"),
  async open(mode) { return { workspace: mode, finish: async () => "captured" }; },
};
const profiles = { scout: { description: "read" }, worker: { writes: true, description: "write" } };
type Job = Child<typeof profiles[keyof typeof profiles], string[], string>;
const scout = { agent: "scout", task: "read" };

test("parallelism is bounded, forks snapshot at dispatch and fresh children receive no history", async () => {
  const gate = Promise.withResolvers<void>();
  const started: string[] = [];
  const runtime = createSubagents({
    profiles, workspaces, maxConcurrent: 2,
    async execute({ task, history, workspace }: Job) {
      started.push(task.task);
      await gate.promise;
      return { history, workspace };
    },
  });
  const history = ["before"];
  const first = runtime.start(scout, { history });
  const second = runtime.start({ agent: "worker", task: "edit" });
  const third = runtime.start({ ...scout, task: "fork", context: "fork" }, { history });
  history.push("after");
  await Promise.resolve();
  expect(started).toEqual(["read", "edit"]);
  expect(third.status).toBe("queued");
  gate.resolve();
  expect(await first.done).toMatchObject({ status: "succeeded", output: { history: undefined, workspace: "memory" } });
  expect(await second.done).toMatchObject({ output: { workspace: "transaction" } });
  expect(await third.done).toMatchObject({ output: { history: ["before"] } });
  expect(third.status).toBe("succeeded");
});

test("rejects unknown agents and missing fork history before opening a workspace", async () => {
  let count = 0;
  const runtime = createSubagents({
    profiles, workspaces: { ...workspaces, async open() { count++; throw new Error("unexpected"); } },
    async execute() { throw new Error("unexpected"); },
  });
  expect(await runtime.spawn({ agent: "toString", task: "x" })).toMatchObject({ status: "failed" });
  expect(await runtime.spawn({ ...scout, context: "fork" })).toMatchObject({ status: "failed" });
  expect(count).toBe(0);
});

test("queued cancellation skips acquisition, running cancellation waits for handoff and releases capacity", async () => {
  const ready = Promise.withResolvers<void>();
  let runs = 0;
  const runtime = createSubagents({
    profiles, workspaces, maxConcurrent: 1,
    async execute({ signal }: Job) {
      if (++runs === 1) {
        ready.resolve();
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      }
    },
  });
  const running = runtime.start(scout);
  const queued = runtime.start(scout);
  const last = runtime.start(scout);
  await ready.promise;
  queued.cancel();
  expect(await queued.done).toMatchObject({ status: "cancelled" });
  running.cancel();
  expect(await running.done).toMatchObject({ status: "cancelled", handoff: "captured" });
  expect((await last.done).status).toBe("succeeded");
  expect(runs).toBe(2);
});

test("a failed handoff surfaces the recovery location and the original error", async () => {
  const runtime = createSubagents({
    profiles,
    workspaces: { ...workspaces, async open() { return { workspace: "", async finish() { throw new Error("inspect here"); } }; } },
    async execute() { throw new Error("worker failed"); },
  });
  expect(await runtime.spawn(scout)).toMatchObject({ status: "failed", error: "worker failed. inspect here" });
});

test("a non-Git adapter can allow writes in memory and bind reports to the caller", async () => {
  const runtime = createSubagents({
    workspaces, profiles,
    async execute({ report, workspace }) {
      report?.({ message: "changed", delivery: "queue" });
      return workspace;
    },
  });
  const reports: unknown[] = [];
  const result = await runtime.spawn({ agent: "worker", task: "edit", workspace: "memory" }, {
    onReport: report => reports.push(report),
  });
  expect(result).toMatchObject({ status: "succeeded", output: "memory" });
  expect(reports).toEqual([{ agent: "worker", id: result.id, message: "changed", delivery: "queue" }]);
});
