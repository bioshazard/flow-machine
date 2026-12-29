import { Database } from "bun:sqlite";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { friendlyName } from "../../lib/names.ts";
import { digest, type Composition, type ModelSizes } from "../../lib/runshape/core/index.ts";
import { pinnedComposition, sqliteRegistry } from "../../lib/runshape/sqlite/index.ts";
import { recoverInterrupted, snapshotModelSizes, type Trace } from "../../lib/runshape/sdk/index.ts";
import type { Assignment, State, Ticket, TicketRecord, TicketStore } from "../application/ports.ts";
import { planRecords } from "../application/tickets.ts";

// Names stay reserved across every effort in this project's database.
export function sqliteAliases(db: Database) {
  db.exec("CREATE TABLE IF NOT EXISTS display_alias (id TEXT PRIMARY KEY NOT NULL, name TEXT UNIQUE NOT NULL)");
  const byId = db.query<{ name: string }, [string]>("SELECT name FROM display_alias WHERE id=?");
  const byName = db.query<{ id: string }, [string]>("SELECT id FROM display_alias WHERE name=?");
  const reserve = db.transaction((id: string) => {
    // Another connection may have claimed the name while we waited for the write lock.
    const saved = byId.get(id);
    if (saved) return saved.name;
    const first = friendlyName(id);
    let name = first;
    for (let i = 1; i < 8 && byName.get(name); i++) name = friendlyName(id + ":" + i);
    if (byName.get(name)) {
      // The next row number gives a fresh suffix even when all word pairs are taken.
      const row = db.query<{ n: number }, []>("SELECT coalesce(max(rowid), 0) + 1 AS n FROM display_alias").get()!;
      name = first + "-" + row.n;
    }
    db.run("INSERT INTO display_alias (id,name) VALUES (?,?)", [id, name]);
    return name;
  });
  return {
    name: (id: string) => byId.get(id)?.name ?? reserve.immediate(id),
    resolve: (name: string) => byName.get(name)?.id,
  };
}

function reference(process: string, revision: string, ticket: Ticket) {
  return digest([process, revision, ticket]).slice(7, 31);
}

export function sqliteTickets(db: Database, process: string): TicketStore {
  db.exec(`CREATE TABLE IF NOT EXISTS ticket (
    process TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, record TEXT NOT NULL,
    PRIMARY KEY (process, kind, id)
  );
  CREATE INDEX IF NOT EXISTS by_delivery_reference
    ON ticket(json_extract(record, '$.reference')) WHERE kind='delivery';
  CREATE TABLE IF NOT EXISTS confirmed_spec (process TEXT PRIMARY KEY, spec TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS saved_plan (process TEXT PRIMARY KEY, plan TEXT NOT NULL, ready TEXT NOT NULL)`);
  const list = db.query<{record:string}, [string]>("SELECT record FROM ticket WHERE process=? ORDER BY rowid");
  const read = db.query<{record:string}, [string, string, string]>("SELECT record FROM ticket WHERE process=? AND kind=? AND id=?");
  const spec = db.query<{spec:string}, [string]>("SELECT spec FROM confirmed_spec WHERE process=?");
  // One database per project. A supplied reference never selects a database or effort.
  const assignments = db.query<{process:string; plan:string; record:string}, [string]>(`
    SELECT t.process, p.plan, t.record FROM ticket t JOIN saved_plan p USING(process)
    WHERE t.kind='delivery' AND json_extract(t.record, '$.reference')=?1
      AND EXISTS (SELECT 1 FROM json_each(p.ready) WHERE value=?1) LIMIT 2
  `);
  return {
    readSpec() {
      const row = spec.get(process);
      return row ? JSON.parse(row.spec) : undefined;
    },
    saveSpec(value) {
      db.run("INSERT OR REPLACE INTO confirmed_spec VALUES (?,?)", [process, JSON.stringify(value)]);
    },
    reference: (revision, ticket) => reference(process, revision, ticket),
    savePlan(plan, ready) {
      db.run("INSERT OR REPLACE INTO saved_plan VALUES (?,?,?)", [process, JSON.stringify(plan), JSON.stringify(ready)]);
    },
    readAssignment(ref) {
      const rows = assignments.all(ref);
      if (rows.length !== 1) return;
      const row = rows[0];
      const plan: Omit<Assignment, "ticket"> = JSON.parse(row.plan);
      const record: TicketRecord = JSON.parse(row.record);
      if (record.kind !== "delivery" || record.status !== "open" || record.verification) return;
      const { id, title, body, dependsOn } = record;
      const ticket = { id, title, body, dependsOn };
      if (reference(row.process, plan.revision, ticket) !== ref) return;
      return { ...plan, ticket };
    },
    list: () => list.all(process).map(row => JSON.parse(row.record)),
    read(kind, id) {
      const row = read.get(process, kind, id);
      return row ? JSON.parse(row.record) : undefined;
    },
    create(ticket) {
      db.run("INSERT INTO ticket VALUES (?,?,?,?)", [process, ticket.kind, ticket.id, JSON.stringify(ticket)]);
    },
    update(ticket) {
      const { changes } = db.run("UPDATE ticket SET record=? WHERE process=? AND kind=? AND id=?",
        [JSON.stringify(ticket), process, ticket.kind, ticket.id]);
      if (!changes) throw new Error("Unknown ticket: " + ticket.id);
    },
    delete(kind, id) {
      const { changes } = db.run("DELETE FROM ticket WHERE process=? AND kind=? AND id=?", [process, kind, id]);
      if (!changes) throw new Error("Unknown ticket: " + id);
    },
    transaction(write) { db.transaction(write).immediate(); },
  };
}

// Evaluation expects contiguous runs. Keep the durable log in observation order.
export function traceSegments(db: Database, process: string): Trace[] {
  return db.query<{ event: string }, [string]>(`
    SELECT event FROM trace WHERE process=?
    ORDER BY min(seq) OVER (PARTITION BY json_extract(event, '$.run')), seq
  `).all(process).map(row => JSON.parse(row.event));
}

// Reading an older release must never initialize or recover its checkpoint.
function inspect<T>(dir: string, read: (db: Database) => T) {
  const path = join(dir, "efforts.sqlite");
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return;
  if (!file.isFile()) throw new Error("Expected an effort database file.");
  using db = new Database(path, { readonly: true, strict: true });
  db.exec("PRAGMA busy_timeout=5000");
  return db.transaction(() => read(db)).deferred();
}

export function lookupExecutable(dir: string, id: string) {
  return inspect(dir, db => {
    const saved = db.query<{ process: string }, [string]>("SELECT process FROM effort WHERE id=?").get(id);
    if (!saved) return;
    const { artifact, lock } = pinnedComposition(db, saved.process).graph;
    return { artifact, lock };
  });
}

function lease(dir: string, process: string) {
  return { lockfilePath: join(dir, process + ".lock"), stale: 30000 };
}

// Read the plan and tracker in the same snapshot as the pin and run checks.
export function readIdleSource(dir: string, id: string) {
  const state = inspect(dir, db => {
    const saved = db.query<{ process: string; state: string }, [string]>(
      "SELECT process, state FROM effort WHERE id=?").get(id);
    if (!saved) return;
    pinnedComposition(db, saved.process);
    const active = db.query<{ run: string }, [string]>(`
      SELECT json_extract(event, '$.run') AS run FROM trace
        WHERE process=?1 AND json_extract(event, '$.type')='run.start'
      EXCEPT SELECT json_extract(event, '$.run') FROM trace
        WHERE process=?1 AND json_extract(event, '$.type')='run.end'
      LIMIT 1
    `).get(saved.process);
    if (active || lockfile.checkSync(join(dir, "efforts.sqlite"), lease(dir, saved.process))) {
      throw new Error("The source effort has unfinished work. Wait for it to settle before copying.");
    }
    const source = JSON.parse(saved.state) as State;
    const process = saved.process;
    if (source.route === "wayfinder" && source.approved?.build && source.tickets) {
      const plan = db.query<{ plan: string }, [string]>("SELECT plan FROM saved_plan WHERE process=?").get(process);
      const records = db.query<{ record: string }, [string]>("SELECT record FROM ticket WHERE process=?").all(process);
      const expected = planRecords({ reference: (rev, ticket) => reference(process, rev, ticket) }, source);
      const actual = new Set(records.map(row => digest(JSON.parse(row.record))));
      if (!plan || digest(JSON.parse(plan.plan)) !== digest({ spec: source.spec, revision: source.revision, base: source.base }) ||
          records.length !== expected.length || expected.some(record => !actual.has(digest(record)))) {
        throw new Error("The source tracker no longer matches the approved plan.");
      }
    }
    return { state: source, process };
  });
  if (!state) throw new Error("No matching effort in this project.");
  return state;
}

export function readIdleCheckpoint(dir: string, id: string): State {
  return readIdleSource(dir, id).state;
}

export function checkpoint(dir: string, id: string, host: Composition, model: string, sizes: ModelSizes, commands: string[] | { check: string[]; prepare?: string[]; quickCheck?: string[] },
  resume?: boolean) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "efforts.sqlite");
  const db = new Database(path, { create: true, strict: true });
  try {
    db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=DELETE;
      CREATE TABLE IF NOT EXISTS effort (
        id TEXT PRIMARY KEY, process TEXT UNIQUE, model TEXT, command TEXT, state TEXT
      );
      CREATE TABLE IF NOT EXISTS effort_models (
        process TEXT PRIMARY KEY, sizes TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS planning_history (
        process TEXT PRIMARY KEY, history TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS trace (
        seq INTEGER PRIMARY KEY, process TEXT, event TEXT
      );
      CREATE INDEX IF NOT EXISTS by_process ON trace(process,seq);
    `);
    const registry = sqliteRegistry(db);
    const read = db.query<{process:string; model:string; command:string; state:string}, [string]>("SELECT * FROM effort WHERE id=?");
    const pin = db.transaction(() => {
      const saved = read.get(id);
      if (saved) {
        if (saved.command !== digest(commands)) throw new Error("Resume with the same project checks and worktree preparation.");
        return registry.resume(saved.process);
      }
      if (resume) return;
      const models = snapshotModelSizes(sizes);
      const pin = registry.start(id, { composition: registry.publish(host, "Wayfinder") });
      const initial: State = { phase: "new", conversation: [], message: "", integrated: [] };
      db.run("INSERT INTO effort VALUES (?,?,?,?,?)", [id, pin.process, model, digest(commands), JSON.stringify(initial)]);
      db.run("INSERT INTO effort_models VALUES (?,?)", [pin.process, JSON.stringify(models)]);
      return pin;
    }).immediate();
    if (!pin) { db.close(); return; }
    const tickets = sqliteTickets(db, pin.process);
    // Keep the installation's choices across restarts, even if its environment changes.
    const saved = db.query<{ sizes: string }, [string]>("SELECT sizes FROM effort_models WHERE process=?").get(pin.process);
    if (!saved) throw new Error("Resume this effort with its original executable.");
    const modelSizes: ModelSizes = JSON.parse(saved.sizes);
    // Keep the start of each operation durable. Group intermediate events
    // with the next checkpoint instead of syncing the disk for every token count.
    const pending: string[] = [];
    const flush = db.transaction((state?: State, history?: string | null) => {
      for (const event of pending) db.run("INSERT INTO trace(process,event) VALUES (?,?)", [pin.process, event]);
      // A trace flush alone can never advance the private conversation.
      if (!state) return;
      db.run("UPDATE effort SET state=? WHERE id=?", [JSON.stringify(state), id]);
      if (history === null) db.run("DELETE FROM planning_history WHERE process=?", [pin.process]);
      else if (history !== undefined) db.run("INSERT OR REPLACE INTO planning_history VALUES (?,?)", [pin.process, history]);
    });
    function save(state?: State, history?: string | null) {
      flush.immediate(state, history);
      pending.length = 0;
    }
    function emit(event: Trace) {
      pending.push(JSON.stringify(event));
      if (event.type === "run.start" || event.type === "run.end" || event.type === "harness.start") save();
    }
    function sideEmit(parentRun: string, source: { researchJob: string } | { discussion: true }) {
      return (event: Trace) => emit(event.type === "run.start" ? { ...event, parentRun, ...source } : event);
    }
    type Start = { seq: number; run: string };
    const recover = ({ seq, run }: Start) => {
      const events = db.query<{ event: string }, [string, number, string]>(`
        SELECT event FROM trace WHERE process=? AND seq>=? AND json_extract(event, '$.run')=? ORDER BY seq
      `).all(pin.process, seq, run).map(row => JSON.parse(row.event) as Trace);
      const interrupted = recoverInterrupted(events, Date.now());
      if (interrupted) emit(interrupted);
    };
    return {
      pin, composition: registry.load(pin.composition), modelSizes, emit, tickets, aliases: sqliteAliases(db),
      get model() { return read.get(id)!.model; },
      setModel(value: string) { db.run("UPDATE effort SET model=? WHERE id=?", [value, id]); },
      read(): State { return JSON.parse(read.get(id)!.state); },
      planningHistory() {
        return db.query<{ history: string }, [string]>("SELECT history FROM planning_history WHERE process=?").get(pin.process)?.history;
      },
      save,
      async acquire() {
        // Hold only this effort across async work, never a long SQLite transaction.
        return lockfile.lock(path, lease(dir, pin.process));
      },
      previous() {
        const last = db.query<Start, [string]>(`
          SELECT seq, json_extract(event, '$.run') AS run FROM trace
          WHERE process=? AND json_extract(event, '$.type')='run.start'
            AND json_extract(event, '$.parentRun') IS NULL
          ORDER BY seq DESC LIMIT 1
        `).get(pin.process);
        if (last) recover(last);
        return last?.run;
      },
      researchEmit(jobId: string, parentRun: string) {
        return sideEmit(parentRun, { researchJob: jobId });
      },
      discussionEmit(parentRun: string) {
        return sideEmit(parentRun, { discussion: true });
      },
      // Only after acquiring the lease. A side run never advances the root run chain.
      recoverSideRuns() {
        const open = db.query<Start, [string, string]>(`
          SELECT seq, json_extract(event, '$.run') AS run FROM trace
          WHERE process=? AND json_extract(event, '$.parentRun') IS NOT NULL
            AND json_extract(event, '$.type')='run.start'
            AND json_extract(event, '$.run') NOT IN (
              SELECT json_extract(event, '$.run') FROM trace WHERE process=? AND json_extract(event, '$.type')='run.end'
            )
          ORDER BY seq
        `).all(pin.process, pin.process);
        for (const start of open) recover(start);
      },
      close() { db.close(); },
    };
  } catch (error) { db.close(); throw error; }
}
