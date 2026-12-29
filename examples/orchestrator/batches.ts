import type { Database } from "bun:sqlite";
import { requireStopped } from "../../lib/subagents/adapters/process.ts";
import type { Job, Store } from "./machine.ts";
import { validateLimits, type Batch, type Gradient, type Limits, type Role, type Stop } from "./supervisor.ts";

type Selection = { process: string; base: string; artifacts?: string };
type RecordData = {
  selection?: Selection;
  id: string;
  limits: Limits;
  tokens: Record<Role, number>;
  deliveries: string[];
  stop?: Stop;
  gradient?: Gradient;
};

// The outer transaction links a new delivery to its batch before work starts.
// The child machine remains the sole owner of delivery recovery and review.
export function batches<A>(db: Database, project: string, repo: string,
  store: Store<A> & { show(id: string): Job<A> }, inspect: () => Gradient) {
  db.exec(`CREATE TABLE IF NOT EXISTS batches (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, repo TEXT NOT NULL, owner INTEGER NOT NULL, data TEXT NOT NULL
  )`);
  let owned: string | undefined;
  function open(input: Limits | string, selection?: Selection) {
    if (owned) throw new Error("A batch is already open.");
    const data = db.transaction((): RecordData => {
      if (typeof input === "string") {
        const row = db.query("SELECT owner,data FROM batches WHERE id=? AND project=? AND repo=?")
          .get(input, project, repo) as { owner: number; data: string } | null;
        if (!row) throw new Error("Unknown batch for this repository and project.");
        requireStopped(row.owner);
        db.run("UPDATE batches SET owner=? WHERE id=?", [process.pid, input]);
        return JSON.parse(row.data);
      }
      validateLimits(input);
      const record: RecordData = {
        id: selection?.process ?? crypto.randomUUID(), selection,
        limits: { maxItems: input.maxItems, ...(input.maxTokens !== undefined && { maxTokens: input.maxTokens }) },
        tokens: { worker: 0, reviewer: 0 }, deliveries: [],
      };
      db.run("INSERT INTO batches VALUES (?, ?, ?, ?, ?)", [record.id, project, repo, process.pid, JSON.stringify(record)]);
      return record;
    }).immediate();
    owned = data.id;
    function save() {
      const change = db.run("UPDATE batches SET data=? WHERE id=? AND owner=?", [JSON.stringify(data), data.id, process.pid]);
      if (!change.changes) throw new Error("Batch is no longer owned.");
    }
    const port: Batch<A> = {
      delivery: {
        ...store,
        claim: db.transaction((resume?: string) => {
          if (resume && resume !== data.deliveries.at(-1)) throw new Error("Wrong delivery for this batch.");
          const job = store.claim(resume);
          if (job && !resume) {
            data.deliveries.push(job.id);
            save();
          }
          return job;
        }).immediate,
      },
      assess() {
        return {
          id: data.id, limits: data.limits, tokens: { ...data.tokens }, stop: data.stop,
          jobs: data.deliveries.map(id => store.show(id)), gradient: data.gradient ?? inspect(),
        };
      },
      finish(reason, gradient) {
        data.stop = reason;
        data.gradient = gradient;
        save();
      },
    };
    return {
      ...port, id: data.id, selection: data.selection,
      usage(role: Role, tokens: number) {
        data.tokens[role] += tokens;
        save();
      },
    };
  }
  return {
    open,
    has: (id: string) => !!db.query("SELECT 1 FROM batches WHERE id=? AND project=? AND repo=?").get(id, project, repo),
    list: () => db.query("SELECT data FROM batches WHERE project=? AND repo=? ORDER BY rowid DESC")
      .all(project, repo).map(row => JSON.parse((row as { data: string }).data) as RecordData),
    close() {
      if (owned) db.run("UPDATE batches SET owner=0 WHERE id=? AND owner=?", [owned, process.pid]);
    },
  };
}
