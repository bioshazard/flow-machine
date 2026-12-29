import { expect, test } from "bun:test";
import { createActor, toPromise } from "xstate";
import { createSubagents, type Workspaces } from "../../lib/subagents/index.ts";
import { subagentActor } from "../../lib/subagents/adapters/xstate.ts";
import { audit } from "./machine.ts";

const profiles = { scout: { description: "read" }, reviewer: { description: "review" } };
const workspaces: Workspaces<string, never> = {
  modes: ["memory", "transaction"],
  resolve: (profile, requested) => requested ?? (profile.writes ? "transaction" : "memory"),
  async open(mode) { return { workspace: mode, finish: async () => undefined }; },
};

test("parallel XState regions wait for both children, including a failed review", async () => {
  const started: string[] = [];
  const gate = Promise.withResolvers<void>();
  const runtime = createSubagents({
    profiles, workspaces,
    async execute({ task }) {
      started.push(task.agent);
      await gate.promise;
      if (task.agent === "reviewer") throw new Error("review failed");
      return task.task;
    },
  });
  const actor = createActor(audit(runtime), { input: "inspect" });
  const reports = toPromise(actor.start());
  await Promise.resolve();
  expect(started.sort()).toEqual(["reviewer", "scout"]);
  gate.resolve();
  expect(await reports).toMatchObject({
    scout: { status: "succeeded", output: "inspect" },
    reviewer: { status: "failed", error: "review failed" },
  });
});

test("stopping the XState actor signals the running child and releases its workspace", async () => {
  const running = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const runtime = createSubagents({
    profiles,
    workspaces: {
      ...workspaces,
      async open() { return { workspace: "", async finish() { released.resolve(); } }; },
    },
    async execute({ signal }) {
      running.resolve();
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
  });
  const actor = createActor(subagentActor(runtime), { input: { task: { agent: "scout", task: "inspect" } } });
  actor.start();
  await running.promise;
  actor.stop();
  await released.promise;
  expect(actor.getSnapshot().status).toBe("stopped");
});

test("an XState caller receives scoped reports without a Pi parent", async () => {
  const runtime = createSubagents({
    profiles, workspaces,
    async execute({ report }) {
      report!({ delivery: "steer", message: "blocked" });
      return "done";
    },
  });
  const reports: unknown[] = [];
  const actor = createActor(subagentActor(runtime), {
    input: { task: { agent: "scout", task: "read" }, onReport: report => reports.push(report) },
  });
  const result = await toPromise(actor.start());
  expect(reports).toEqual([{ id: result.id, agent: "scout", delivery: "steer", message: "blocked" }]);
});
