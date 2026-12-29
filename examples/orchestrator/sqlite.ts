import type { Trace } from "../../lib/runshape/sdk/index.ts";
import { realpathSync } from "node:fs";
import { requireStopped } from "../../lib/subagents/adapters/process.ts";
import { backlog, openDatabase } from "../granularity-gradient/database.ts";
import { inspect } from "../granularity-gradient/gradient.ts";
import { batches } from "./batches.ts";
import { select, type Job, type Outcome } from "./machine.ts";

// One active delivery per project. Backlog changes and the terminal checkpoint
// share a transaction. No database lock is held over a model or Git operation.
export function deliveries<A>(repo: string, path?: string, project?: string) {
  const root = realpathSync(repo);
  const db = openDatabase(path);
  const gradient = backlog(db, project);
  const scope = gradient.project;
  db.exec(`
    CREATE TABLE IF NOT EXISTS factory_events (batch TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS events_by_batch ON factory_events(batch);
    CREATE TABLE IF NOT EXISTS deliveries (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, repo TEXT NOT NULL,
      owner INTEGER NOT NULL, finished INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS active_delivery ON deliveries(project) WHERE finished = 0;
  `);
  let owned: string | undefined;
  function read(id: string) {
    const row = db.query("SELECT owner,data FROM deliveries WHERE id=? AND project=? AND repo=?")
      .get(id, scope, root) as { owner: number; data: string } | null;
    if (!row) throw new Error("Unknown delivery for this repository and project.");
    return { owner: row.owner, job: JSON.parse(row.data) as Job<A> };
  }
  function save(job: Job<A>) {
    if (job.id !== owned) throw new Error("Delivery is not owned.");
    const result = db.run("UPDATE deliveries SET data=?,finished=? WHERE id=? AND owner=? AND finished=0",
      [JSON.stringify(job), Number(!!job.outcome), job.id, process.pid]);
    if (!result.changes) throw new Error("Delivery changed.");
  }
  const store = {
    project: scope,
    show: (id: string) => read(id).job,
    list: () => db.query("SELECT data FROM deliveries WHERE project=? AND repo=? ORDER BY rowid DESC")
      .all(scope, root).map(row => JSON.parse((row as { data: string }).data) as Job<A>),
    claim: db.transaction((id?: string): Job<A> | undefined => {
      if (id) {
        const { owner, job } = read(id);
        if (job.outcome) return job;
        requireStopped(owner);
        db.run("UPDATE deliveries SET owner=? WHERE id=?", [process.pid, id]);
        owned = id;
        return job;
      }
      const pending = db.query("SELECT id FROM deliveries WHERE project=? AND finished=0").get(scope) as { id: string } | null;
      if (pending) throw new Error(`Active delivery. Inspect or resume ${pending.id} in its original repository.`);
      const { revision, items } = gradient.read();
      const item = select(items);
      if (!item) return;
      const job = { id: crypto.randomUUID(), item, revision };
      db.run("INSERT INTO deliveries VALUES (?, ?, ?, ?, 0, ?)", [job.id, scope, root, process.pid, JSON.stringify(job)]);
      owned = job.id;
      return job;
    }).immediate,
    save,
    finish: db.transaction((job: Job<A>, outcome: Outcome) => {
      const snapshot = gradient.read();
      const item = snapshot.items.find(i => i.id === job.item.id);
      if (snapshot.revision !== job.revision || item?.status !== "active") outcome = "stale";
      else if (outcome === "reviewed") {
        item.status = "reviewed";
        item.delivery = job.id;
        gradient.commit(snapshot);
      }
      const done = { ...job, outcome };
      save(done);
      return done;
    }).immediate,
  };
  const batch = batches(db, scope, root, store, () => {
    const { revision, items } = gradient.read();
    return { revision, ...inspect(items) };
  });
  return {
    ...store, batch, db, root,
    record(id: string, event: Trace) {
      db.run("INSERT INTO factory_events VALUES (?,?)", [id, JSON.stringify(event)]);
    },
    trace(id: string): Trace[] {
      return db.query<{ data: string }, [string, string, string]>(`SELECT e.data FROM factory_events e
        JOIN batches b ON b.id=e.batch WHERE b.id=? AND b.project=? AND b.repo=? ORDER BY e.rowid`)
        .all(id, scope, root).map(row => JSON.parse(row.data));
    },
    close() {
      batch.close();
      if (owned) db.run("UPDATE deliveries SET owner=0 WHERE id=? AND owner=?", [owned, process.pid]);
      db.close();
    },
  };
}
