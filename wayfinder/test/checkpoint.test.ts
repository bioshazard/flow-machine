import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { measureTrace } from "../../lib/runshape/eval/index.ts";
import { checkpoint, traceSegments } from "../adapters/sqlite.ts";
import { release } from "../release.ts";
import { project } from "./subscriptions.ts";

const host = release("local", () => []);
const sizes = { large: "large", medium: "medium", small: "small" };
function open(dir: string, id = "cancel") {
  return checkpoint(dir, id, host, "workflow", sizes, ["true"])!;
}

test("a new command leaves active research open and evaluation includes both overlapping runs", () => {
  using p = project();
  const store = open(p.dir);
  const { process } = store.pin;
  const research = store.researchEmit("terms", "save");
  store.emit({ type: "run.start", at: 1, run: "save", process });
  research({ type: "run.start", at: 2, run: "lookup", process });
  store.emit({ type: "run.end", at: 3, run: "save", tokens: 0 });
  research({ type: "harness.start", at: 4, run: "lookup", invocation: "a", slot: "research" });
  expect(store.previous()).toBe("save");
  store.emit({ type: "run.start", at: 5, run: "answer", process });
  store.emit({ type: "harness.start", at: 6, run: "answer", invocation: "b", slot: "grill" });
  const usage = { type: "turn", tokens: 7, breakdown: { input: 4, output: 3, cacheRead: 0, cacheWrite: 0 } };
  research({ ...usage, at: 7, run: "lookup", invocation: "a" });
  store.emit({ ...usage, at: 8, run: "answer", invocation: "b" });
  store.emit({ type: "run.end", at: 9, run: "answer", tokens: 7 });
  research({ type: "run.end", at: 10, run: "lookup", tokens: 7 });
  expect(store.previous()).toBe("answer");
  store.close();

  using db = new Database(join(p.dir, "efforts.sqlite"));
  const trace = traceSegments(db, process);
  expect(trace.find(e => e.run === "lookup")).toMatchObject({ researchJob: "terms", parentRun: "save" });
  const totals = measureTrace(trace);
  expect(totals.tokens).toBe(14);
  expect(totals.jobs.map(j => j.slot)).toEqual(["research", "grill"]);
});

test("a new owner recovers each interrupted research run once, separately from the foreground", () => {
  using p = project();
  const store = open(p.dir);
  const { process } = store.pin;
  store.emit({ type: "run.start", at: 1, run: "save", process });
  for (const run of ["a", "b", "done"]) {
    const emit = store.researchEmit(run, "save");
    emit({ type: "run.start", at: 2, run, process });
    emit({ type: "harness.start", at: 3, run, invocation: run });
    if (run === "done") emit({ type: "run.end", at: 4, run, status: "completed" });
  }
  store.close();
  const other = open(p.dir, "other");
  other.researchEmit("a", "save")({ type: "run.start", at: 5, run: "other", process: other.pin.process });
  other.close();

  const resumed = open(p.dir);
  resumed.recoverSideRuns();
  resumed.recoverSideRuns();
  expect(resumed.previous()).toBe("save");
  resumed.close();
  using db = new Database(join(p.dir, "efforts.sqlite"));
  const ends = traceSegments(db, process).filter(e => e.type === "run.end");
  expect(ends.map(e => [e.run, e.status, e.unfinishedInvocations])).toEqual([
    ["save", "interrupted", []], ["a", "interrupted", ["a"]], ["b", "interrupted", ["b"]],
    ["done", "completed", undefined],
  ]);
  expect(traceSegments(db, other.pin.process)).toHaveLength(1);
});

test("private planning history survives reopening only within its own effort", () => {
  using p = project();
  const first = open(p.dir);
  const state = { ...first.read(), message: "When should access end?" };
  first.save(state, "private scout report");
  first.save(undefined, "unfinished turn");
  first.save(state);
  first.close();

  const other = open(p.dir, "other");
  expect(other.planningHistory()).toBeUndefined();
  other.close();

  const resumed = open(p.dir);
  expect(resumed.read()).toEqual(state);
  expect(resumed.planningHistory()).toBe("private scout report");
  resumed.save(state, null);
  expect(resumed.planningHistory()).toBeUndefined();
  resumed.close();
});

test("an older effort gains history storage and a failed history write rolls back its state", () => {
  using p = project();
  const first = open(p.dir);
  const state = { ...first.read(), message: "Existing plan" };
  first.save(state);
  first.close();
  using db = new Database(join(p.dir, "efforts.sqlite"));
  db.exec("DROP TABLE planning_history");

  const resumed = open(p.dir);
  expect(resumed.read()).toEqual(state);
  expect(resumed.planningHistory()).toBeUndefined();
  resumed.save(state, "accepted");
  db.exec(`CREATE TRIGGER fail_history BEFORE INSERT ON planning_history
    BEGIN SELECT RAISE(ABORT, 'history write failed'); END`);
  expect(() => resumed.save({ ...state, message: "Revised plan" }, "revised")).toThrow("history write failed");
  expect(resumed.read()).toEqual(state);
  expect(resumed.planningHistory()).toBe("accepted");
  resumed.close();
});
