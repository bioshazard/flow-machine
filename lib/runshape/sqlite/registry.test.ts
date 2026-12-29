import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonical, compositionId, digest, harnessId, memoryRegistry, type Composition, type Evidence, type Registry,
} from "../core/index.ts";
import { sqliteRegistry } from "./index.ts";

function factory(instructions = "Implement"): Composition {
  const slot = { input: digest("work-order"), result: digest("candidate") };
  return {
    graph: { artifact: digest("bundle"), entrypoint: "machine", lock: digest("lock"), slots: { work: slot } },
    bindings: { work: {
      ...slot, output: digest("patch"), instructions, model: "test-model", skills: [],
      tools: [{ name: "read", description: "Read a file.", parameters: { type: "object" } }],
      delegates: [], context: "fresh", gate: digest("validate"), limits: { wallMs: 100, tokens: 100, toolCalls: 1 },
    } },
    segmentation: "per-delivery", limits: { wallMs: 500, transitions: 5, artifacts: 2 },
  };
}

test("canonicalizes plain JSON by member name, preserves array order and rejects lossy values", () => {
  expect(canonical({ b: 1, a: { z: true, c: null } })).toBe('{"a":{"c":null,"z":true},"b":1}');
  expect(digest(["a", "b"])).not.toBe(digest(["b", "a"]));
  const loop: unknown[] = [];
  loop.push(loop);
  for (const value of [
    loop, NaN, { a: undefined }, new Date(), new Array(2), () => "hi",
    { [Symbol()]: "hidden" }, { get a() { return 1; } },
  ]) {
    expect(() => digest(value)).toThrow();
  }
});

test("harness identity stays compatible with traces and independent of the graph", () => {
  const value = factory();
  const h = value.bindings.work;
  const id = harnessId(h);
  expect(id).toBe(digest({ schema: "runshape.harness/v1", harness: h }));
  const release = compositionId(value);
  value.graph.artifact = digest("another-build");
  expect(compositionId(value)).not.toBe(release);
  expect(harnessId(h)).toBe(id);
  h.agents = ["Read project conventions first."];
  expect(harnessId(h)).not.toBe(id);
  for (const agents of [[" "], ["a", "a"], "single", null]) {
    Object.assign(h, { agents });
    expect(() => harnessId(h)).toThrow();
    expect(() => compositionId(value)).toThrow();
  }
});

test("rejects unrecognized fields throughout a release", () => {
  const value = factory();
  const h = value.bindings.work;
  h.model = { selection: "user" };
  for (const part of [value, value.graph, value.graph.slots.work, value.limits, h, h.limits, h.model]) {
    Object.assign(part, { typo: "ignored?" });
    expect(() => compositionId(value)).toThrow("Unknown field: typo");
    Reflect.deleteProperty(part, "typo");
  }
});

function evaluation(composition: string, decision: Evidence["decision"]): Evidence {
  const evaluatedAt = Date.now();
  return {
    scope: "terminal_process", evaluatedAt, evaluator: "checks",
    composition, decision, reference: digest({ composition, decision, evaluatedAt }),
  };
}

function conformance(open: () => Registry) {
  let r: Registry;
  beforeEach(() => { r = open(); });

  test("independent harness versions share provenance across graphs and leave pins unchanged", () => {
    const value = factory();
    const work = value.bindings.work;
    const id = r.publishHarness(work, "library");
    expect(id).toBe(harnessId(work));
    expect(r.publishHarness(r.loadHarness(id), "library")).toBe(id);
    expect(Object.isFrozen(r.loadHarness(id).tools[0].parameters)).toBe(true);
    const composition = r.publish(value, "app");
    const pin = r.start("job", { composition });
    value.graph.artifact = digest("another-build");
    expect(r.publish(value, "other")).not.toBe(composition);
    expect(r.provenance(id)).toEqual(["library", "app", "other"]);
    expect(r.provenance(composition)).toEqual(["app"]);

    work.instructions = "Inspect first";
    const next = r.publishHarness(work, "revision");
    expect(next).not.toBe(id);
    expect(r.loadHarness(next)).toEqual(work);
    expect(r.loadHarness(id)).toEqual(factory().bindings.work);
    expect(r.load(r.resume(pin.process).composition)).toEqual(factory());
  });

  test("rejects invalid harnesses, missing versions and use of the wrong kind of ID", () => {
    const value = factory();
    const work = value.bindings.work;
    const id = harnessId(work);
    expect(() => r.publishHarness(work, " ")).toThrow();
    expect(() => r.publishHarness({ ...work, instructions: "" }, "invalid")).toThrow();
    expect(() => r.loadHarness(id)).toThrow("Unknown");
    const composition = r.publish(value, "app");
    expect(r.loadHarness(id)).toEqual(work);
    expect(() => r.loadHarness(composition)).toThrow();
    expect(() => r.load(id)).toThrow();
    expect(() => r.start("key", { composition: id })).toThrow();
  });

  test("provenance and object insertion order do not change identity, a prompt edit does", () => {
    const value = factory();
    const a = r.publish(value, "commit1");
    const { graph, ...rest } = value;
    expect(r.publish({ ...rest, graph }, "commit2")).toBe(a);
    expect(r.provenance(a)).toEqual(["commit1", "commit2"]);
    expect(r.label("production")).toBeUndefined();
    value.bindings.work.instructions = "Inspect first";
    expect(r.publish(value, "commit3")).not.toBe(a);
    expect(compositionId(r.load(a))).toBe(a);
    expect(Object.isFrozen(r.load(a).bindings.work)).toBe(true);
    expect(r.load(a).bindings.work.instructions).toBe("Implement");
  });

  test("reasoning is validated and pinned with the harness across release changes", () => {
    const value = factory();
    const work = value.bindings.work;
    const legacy = harnessId(work);
    work.reasoning = "medium";
    const id = harnessId(work);
    expect(id).not.toBe(legacy);
    const composition = r.publish(value, "first");
    const pin = r.start("job", { composition });
    work.reasoning = "high";
    expect(harnessId(work)).not.toBe(id);
    expect(r.publish(value, "revised")).not.toBe(composition);
    expect(r.load(r.resume(pin.process).composition).bindings.work.reasoning).toBe("medium");
    for (const reasoning of [null, true, "", "auto", "Medium", { effort: "high" }]) {
      Object.assign(work, { reasoning });
      expect(() => harnessId(work)).toThrow("reasoning");
      expect(() => r.publish(value, "invalid")).toThrow("reasoning");
    }
  });

  test("a pinned release keeps its tool version and rejects ambiguous or executable definitions", () => {
    const value = factory();
    const work = value.bindings.work;
    const read = work.tools[0];
    const id = r.publish(value, "first");
    const pin = r.start("job", { composition: id });
    work.tools = [{ ...read, description: "Inspect the patch." }];
    expect(r.publish(value, "revised")).not.toBe(id);
    expect(r.load(r.resume(pin.process).composition).bindings.work.tools).toEqual([read]);
    for (const tools of [["read"], [read, ...work.tools], [{ ...read, execute: "host" }]]) {
      Object.assign(work, { tools });
      expect(() => r.publish(value, "invalid")).toThrow();
    }
  });

  test("validates all bindings, contracts and limits before publication", () => {
    const value = factory();
    expect(() => r.publish({ ...value, bindings: {} }, "x")).toThrow("slots");
    expect(() => r.publish({ ...value, bindings: { ...value.bindings, extra: value.bindings.work } }, "x")).toThrow("slots");
    for (const key of ["artifact", "lock"]) {
      expect(() => r.publish({ ...value, graph: { ...value.graph, [key]: "local" } }, "x")).toThrow("SHA-256");
    }
    for (const key of ["input", "output", "result", "gate", "resources"]) {
      expect(() => r.publishHarness({ ...value.bindings.work, [key]: "local" }, "x")).toThrow("SHA-256");
    }
    value.bindings.work.result = digest("different");
    expect(() => r.publish(value, "x")).toThrow("Incompatible");
    value.bindings.work.result = digest("candidate");
    value.bindings.work.limits.tokens = 0;
    expect(() => r.publish(value, "x")).toThrow("limits");
    expect(() => compositionId(value)).toThrow("limits");
    expect(() => r.start("key", { composition: compositionId(factory()) })).toThrow("Unknown");
  });

  test("rollback needs a failed evaluation of the current release and preserves existing pins", () => {
    const now = Date.now();
    using clock = spyOn(Date, "now").mockReturnValue(now);
    const a = r.publish(factory(), "x");
    const b = r.publish(factory("Inspect first"), "y");
    const label = "production";
    const move = (revision: number, id: string, evidence?: Evidence) =>
      r.move(label, revision, id, "operator", "test", evidence);
    expect(() => move(0, a, evaluation(a, "accept"))).toThrow();
    move(0, a);
    expect(() => move(1, a)).toThrow("already");
    expect(() => r.start("first", { label, composition: b })).toThrow("Ambiguous");
    const pin = r.start("first", { label });
    expect(pin).toMatchObject({ composition: a, label, revision: 1 });
    const pass = evaluation(b, "accept");
    expect(() => move(1, b)).toThrow("evidence");
    expect(() => move(1, b, { ...pass, evaluatedAt: now - 86_400_001 })).toThrow("fresh");
    expect(() => move(1, b, { ...pass, composition: a })).toThrow("evidence");
    move(1, b, pass);
    expect(() => move(1, a)).toThrow("Stale");
    expect(r.start("first", { label })).toEqual(pin);
    expect(() => r.start("first", { composition: a })).toThrow("different target");
    expect(r.resume(pin.process)).toEqual(pin);
    const second = r.start("second", { label });
    expect(second).toMatchObject({ composition: b, revision: 2 });
    clock.mockReturnValue(now + 1);
    const fail = evaluation(b, "reject");
    expect(() => move(2, a)).toThrow("evidence");
    // @ts-expect-error JS callers must supply rollback evidence too.
    expect(() => r.rollback(label, 2, a, "operator", "regression")).toThrow();
    for (const invalid of [evaluation(b, "accept"), evaluation(a, "reject"), { ...fail, evaluatedAt: now - 1 }]) {
      expect(() => r.rollback(label, 2, a, "operator", "regression", invalid)).toThrow();
    }
    r.rollback(label, 2, a, "operator", "regression", fail);
    expect(() => r.rollback(label, 2, a, "operator", "retry", fail)).toThrow("Stale");
    expect(r.history(label).map(h => h.composition)).toEqual([a, b, a]);
    expect(r.history(label).map(h => h.decision)).toEqual(["bootstrap", "promotion", "rollback"]);
    expect(r.history(label)[1]).toMatchObject({ previous: a, actor: "operator", evidence: pass });
    expect(r.history(label)[2]).toMatchObject({ previous: b, reason: "regression", evidence: fail });
    expect(r.audit(label)).toEqual(r.history(label));
    expect(r.resume(second.process)).toEqual(second);
    expect(r.label(label)).toEqual({ revision: 3, composition: a });
    expect(r.start("third", { label })).toMatchObject({ composition: a, revision: 3 });
    clock.mockReturnValue(now + 2);
    expect(() => r.rollback(label, 3, b, "operator", "fallback", evaluation(a, "reject"))).toThrow();
    expect(() => move(3, b)).toThrow("evidence");
    expect(() => move(3, b, pass)).toThrow();
    expect(() => move(3, b, { ...pass, evaluatedAt: Date.now() })).toThrow();
    expect(() => move(3, b, { ...pass, reference: "prior" })).toThrow();
    expect(move(3, b, evaluation(b, "accept")).decision).toBe("promotion");
    expect(() => r.rollback(label, 4, a, "operator", "retry", fail)).toThrow();
    expect(r.audit(label)).toHaveLength(4);
  });

  test("only valid rejections enter the audit and they never select a rollback destination", () => {
    const now = Date.now();
    using clock = spyOn(Date, "now").mockReturnValue(now);
    const label = "production";
    const a = r.publish(factory(), "x");
    const b = r.publish(factory("Inspect first"), "y");
    const initial = r.move(label, 0, a, "operator", "baseline");
    const fail = evaluation(b, "reject");
    const propose = (evidence: Evidence) => r.move(label, 1, b, "operator", "trial", evidence);
    for (const invalid of [
      { composition: a }, { evaluatedAt: now - 86_400_001 }, { evaluatedAt: now + 1 },
      { evaluator: "" }, { reference: " " }, { scope: "step" }, { decision: "unknown" }, { typo: true },
    ]) {
      expect(() => propose({ ...fail, ...invalid } as Evidence)).toThrow();
    }
    expect(r.audit(label)).toEqual([initial]);
    expect(() => propose(fail)).toThrow();
    expect(r.audit(label)[1]).toMatchObject({
      decision: "rejection", previous: a, composition: b, revision: 1,
      actor: "operator", reason: "trial", evidence: fail,
    });
    expect(r.history(label)).toEqual([initial]);
    expect(r.start("job", { label })).toMatchObject({ composition: a, revision: 1 });
    expect(() => r.rollback(label, 1, b, "operator", "fallback", evaluation(a, "reject"))).toThrow();
    expect(() => propose(fail)).toThrow();
    const earlier = { ...fail, evaluatedAt: now - 2, reference: "earlier" };
    expect(() => propose(earlier)).toThrow("Rejected");
    const pass = evaluation(b, "accept");
    expect(() => propose({ ...pass, evaluatedAt: now - 1 })).toThrow();
    expect(() => propose(pass)).toThrow();
    clock.mockReturnValue(now + 1);
    const change = propose(evaluation(b, "accept"));
    expect(change).toMatchObject({ decision: "promotion", revision: 2, previous: a });
    expect(() => propose(fail)).toThrow("Stale");
    expect(r.audit(label).map(h => h.evidence)).toEqual([undefined, fail, earlier, change.evidence]);
    expect(r.history(label)).toEqual([initial, change]);
  });
}

describe("memory registry", () => conformance(memoryRegistry));
describe("SQLite registry", () => {
  let db: Database;
  let r: Registry;
  beforeEach(() => {
    db = new Database(":memory:");
    r = sqliteRegistry(db);
  });
  conformance(() => r);
  afterEach(() => db.close());

  function records(key: string) {
    return db.query<{ value: string }, [string]>("SELECT value FROM runshape_registry WHERE key=?")
      .all(key).map(row => row.value);
  }

  test("stores one harness for repeated bindings and keeps the original composition digest", () => {
    const value = factory();
    value.graph.slots.retry = value.graph.slots.work;
    value.bindings.retry = value.bindings.work;
    const id = harnessId(value.bindings.work);
    const composition = r.publish(value, "app");
    expect(composition).toBe(digest({ schema: "runshape.composition/v1", value }));
    expect(r.publishHarness(value.bindings.work, "app")).toBe(id);
    expect(records("harness:" + id)).toHaveLength(1);
    expect(r.provenance(id)).toEqual(["app"]);
    expect(records("release:" + composition)).toEqual([canonical({
      schema: "runshape.composition/v2", value: { ...value, bindings: { work: id, retry: id } },
    })]);
    expect(r.load(composition)).toEqual(value);
  });

  test("checks referenced harnesses on every load and resume", () => {
    const value = factory();
    const composition = r.publish(value, "app");
    const pin = r.start("job", { composition });
    const id = harnessId(value.bindings.work);
    const other = r.publishHarness(factory("Substitute").bindings.work, "other");
    const release = "release:" + composition;
    const [original] = records(release);
    for (const ref of [other, composition]) {
      db.run("UPDATE runshape_registry SET value=? WHERE key=?", [original.replace(id, ref), release]);
      expect(() => r.resume(pin.process)).toThrow();
    }
    db.run("UPDATE runshape_registry SET value=? WHERE key=?", [original, release]);

    const key = "harness:" + id;
    db.run("UPDATE runshape_registry SET value=? WHERE key=?", [records("harness:" + other)[0], key]);
    expect(() => r.loadHarness(id)).toThrow("integrity");
    expect(() => r.resume(pin.process)).toThrow("integrity");
    expect(() => r.publishHarness(value.bindings.work, "again")).toThrow();
    expect(() => r.publish(value, "again")).toThrow();
    db.run("DELETE FROM runshape_registry WHERE key=?", [key]);
    expect(() => r.load(composition)).toThrow();
    expect(() => r.resume(pin.process)).toThrow();
    expect(() => r.publish(value, "again")).toThrow();
  });

  test("failed publication rolls back new harnesses and provenance", () => {
    const value = factory();
    const id = r.publishHarness(value.bindings.work, "library");
    value.graph.slots.review = value.graph.slots.work;
    value.bindings.review = factory("Review").bindings.work;
    const review = harnessId(value.bindings.review);
    db.exec(`CREATE TRIGGER fail BEFORE INSERT ON runshape_registry WHEN NEW.key LIKE 'release:%'
      BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
    expect(() => r.publish(value, "app")).toThrow("write failed");
    expect(r.provenance(id)).toEqual(["library"]);
    expect(r.provenance(review)).toEqual([]);
    expect(() => r.loadHarness(review)).toThrow();
    expect(() => r.load(compositionId(value))).toThrow();
  });

  test("reads and republishes an embedded v1 release without rewriting pinned data", () => {
    const value = factory();
    const raw = canonical({ schema: "runshape.composition/v1", value });
    const composition = compositionId(value);
    db.run("INSERT INTO runshape_registry(key,value) VALUES (?,?)", ["release:" + composition, raw]);
    const pin = r.start("legacy", { composition });
    expect(r.load(composition)).toEqual(value);
    expect(r.publish(value, "again")).toBe(composition);
    expect(records("release:" + composition)).toEqual([raw]);
    expect(r.loadHarness(harnessId(value.bindings.work))).toEqual(value.bindings.work);
    expect(r.resume(pin.process)).toEqual(pin);
  });
});

test("SQLite pins join application transactions, survive reopen and reject corrupt closure data", () => {
  const dir = mkdtempSync(join(tmpdir(), "registry-"));
  const path = join(dir, "db");
  let db = new Database(path);
  try {
    const r = sqliteRegistry(db);
    const composition = r.publish(factory(), "x");
    let abandoned = "";
    expect(db.transaction(() => {
      abandoned = r.start("key", { composition }).process;
      throw new Error("checkpoint failed");
    })).toThrow("checkpoint failed");
    expect(() => r.resume(abandoned)).toThrow("Unknown");
    const pin = r.start("key", { composition, assignment: "cohort-B" });
    db.close();
    db = new Database(path);
    const reopened = sqliteRegistry(db);
    expect(reopened.resume(pin.process)).toEqual(pin);
    expect(pin.assignment).toBe("cohort-B");
    const another = reopened.start("new", { composition });
    db.run("UPDATE runshape_registry SET value=? WHERE key=?", [canonical(pin), "pin:" + another.process]);
    expect(() => reopened.resume(another.process)).toThrow("integrity");
    db.run("UPDATE runshape_registry SET value='{}' WHERE key=?", ["release:" + composition]);
    expect(() => reopened.resume(pin.process)).toThrow("integrity");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
