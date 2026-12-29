import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { checkpoint, traceSegments } from "../adapters/sqlite.ts";
import { release } from "../release.ts";
import { project } from "./subscriptions.ts";

test("a live question never replaces the build in the run chain, even after a crash", () => {
  using p = project();
  const host = release("local", () => []);
  const sizes = { large: "large", medium: "medium", small: "small" };
  const open = () => checkpoint(p.dir, "cancel", host, "workflow", sizes, ["true"])!;
  const store = open();
  const { process } = store.pin;
  const state = { ...store.read(), phase: "working" as const };
  store.save(state, "accepted plan");
  store.emit({ type: "run.start", run: "build", at: 1, process });
  store.emit({ type: "harness.start", run: "build", at: 2, slot: "implement", invocation: "worker" });
  const discuss = store.discussionEmit("build");
  discuss({ type: "run.start", run: "first", at: 3, process });
  discuss({ type: "run.end", run: "first", at: 4, status: "completed" });
  discuss({ type: "run.start", run: "follow-up", at: 5, process });
  discuss({ type: "harness.start", run: "follow-up", at: 6, slot: "discuss", invocation: "reply" });
  store.close();

  const resumed = open();
  using db = new Database(join(p.dir, "efforts.sqlite"), { readonly: true });
  const ends = () => traceSegments(db, process).filter(e => e.type === "run.end");
  expect(ends().map(e => e.run)).toEqual(["first"]);
  expect(traceSegments(db, process).find(e => e.run === "follow-up")).toMatchObject({
    type: "run.start", discussion: true, parentRun: "build",
  });
  resumed.recoverSideRuns();
  resumed.recoverSideRuns();
  expect(ends().map(e => [e.run, e.status, e.unfinishedInvocations])).toEqual([
    ["first", "completed", undefined], ["follow-up", "interrupted", ["reply"]],
  ]);
  expect(resumed.previous()).toBe("build");
  expect(ends().find(e => e.run === "build")).toMatchObject({ status: "interrupted", unfinishedInvocations: ["worker"] });
  expect(resumed.read()).toEqual(state);
  expect(resumed.planningHistory()).toBe("accepted plan");
  resumed.close();
});
