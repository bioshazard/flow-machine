import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createActor, toPromise } from "xstate";
import { openStore } from "../granularity-gradient/database.ts";
import type { Execution } from "./machine.ts";
import { deliveries } from "./sqlite.ts";
import { supervisor, type Batch } from "./supervisor.ts";

let repo: string;
let db: string;
let gradient: ReturnType<typeof openStore>;
let store: ReturnType<typeof deliveries<string>>;
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "pi-supervisor-"));
  db = join(repo, "gradient.sqlite");
  gradient = openStore(db, "sample");
  store = deliveries<string>(repo, db, "sample");
});
afterEach(() => {
  store.close();
  gradient.close();
  rmSync(repo, { recursive: true, force: true });
});

function populate(count = 2) {
  gradient.commit({ revision: 0, items: Array.from({ length: count }, (_, i) => ({
    id: i + 1, title: "item " + (i + 1), criteria: ["works"], status: "active" as const, kind: "ready" as const,
  })) });
}
const ok: Execution<string> = {
  async work(item, started) { started("worker-" + item.id); return { artifact: "candidate-" + item.id }; },
  async review() { return { decision: "approve", summary: "yes", checks: [{ met: true, evidence: "diff" }] }; },
  async recover() { throw new Error("unexpected recovery"); },
  async intact() { return true; },
};
function run(batch: Batch<string>, overrides: Partial<Execution<string>> = {}) {
  const actor = createActor(supervisor(batch, { ...ok, ...overrides }));
  const done = toPromise(actor);
  actor.start();
  return done;
}

test("the supervisor reassesses the live gradient after each review and respects the item limit", async () => {
  populate(3);
  const batch = store.batch.open({ maxItems: 2 });
  let reads = 0;
  const result = await run({
    ...batch,
    assess() {
      if (++reads === 2) {
        const changed = gradient.read();
        changed.items.reverse();
        gradient.commit(changed);
      }
      return batch.assess();
    },
  });
  expect(reads).toBe(3);
  expect(result.jobs.map(j => j.item.id)).toEqual([1, 3]);
  expect(result.stop).toBe("item_limit");
  expect(result.gradient.ready).toBe(1);
});

test("coarse work cannot trigger planning or a worker", async () => {
  gradient.commit({ revision: 0, items: [{ id: 1, title: "future", status: "active", kind: "intent", criteria: [] }] });
  const result = await run(store.batch.open({ maxItems: 3 }));
  expect(result.stop).toBe("no_ready_item");
  expect(result.jobs).toHaveLength(0);
  expect(result.gradient.gaps).toHaveLength(1);
  expect(gradient.read().revision).toBe(1);
});

for (const outcome of ["blocked", "changes_requested", "stale"] as const) {
  test(`a ${outcome} delivery stops the loop without retrying or skipping ahead`, async () => {
    populate();
    const result = await run(store.batch.open({ maxItems: 3 }), {
      async work(item, started, signal) {
        if (outcome === "blocked") return { error: "missing prerequisite" };
        if (outcome === "stale") gradient.commit(gradient.read());
        return ok.work(item, started, signal);
      },
      async review(item, artifact, signal) {
        const review = await ok.review(item, artifact, signal);
        return outcome === "changes_requested" ? { ...review, decision: "changes_requested" } : review;
      },
    });
    expect(result.stop).toBe(outcome);
    expect(result.jobs).toHaveLength(1);
    expect(result.gradient.ready).toBe(2);
  });
}

test("resumption reconciles the last job even over budget, then stops without another claim", async () => {
  populate();
  const batch = store.batch.open({ maxItems: 3, maxTokens: 100 });
  const other = deliveries<string>(repo, db, "sample");
  try { expect(() => other.batch.open(batch.id)).toThrow("still owned"); }
  finally { other.close(); }
  await expect(run(batch, {
    async review() {
      batch.usage("worker", 101);
      throw new Error("lost connection");
    },
  })).rejects.toThrow("lost connection");
  store.close();
  store = deliveries<string>(repo, db, "sample");
  const resumed = store.batch.open(batch.id);
  const result = await run(resumed, {
    async work() { throw new Error("unexpected dispatch"); },
    async review(...args) {
      resumed.usage("reviewer", 12);
      return ok.review(...args);
    },
  });
  expect(result.stop).toBe("token_limit");
  expect(result.tokens).toEqual({ worker: 101, reviewer: 12 });
  expect(result.jobs.map(job => job.outcome)).toEqual(["reviewed"]);
  expect(result.gradient.ready).toBe(1);
  store.close();
  store = deliveries<string>(repo, db, "sample");
  expect(await run(store.batch.open(batch.id))).toEqual(result);
});

test("bad limits never create a batch", () => {
  for (const n of [0, -1, NaN, 1.2, Infinity]) {
    expect(() => store.batch.open({ maxItems: n })).toThrow("positive integers");
    expect(() => store.batch.open({ maxItems: 1, maxTokens: n })).toThrow("positive integers");
  }
  expect(store.batch.list()).toHaveLength(0);
});
