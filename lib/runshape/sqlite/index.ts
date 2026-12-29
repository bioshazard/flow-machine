import type { Database } from "bun:sqlite";
import { registry, type Registry } from "../core/index.ts";

// The caller owns the connection, so pinning can share its transaction with
// application state. Bun's nested transactions use SQLite savepoints.
export function sqliteRegistry(db: Database): Registry {
  db.exec(`CREATE TABLE IF NOT EXISTS runshape_registry (
    id INTEGER PRIMARY KEY, key TEXT NOT NULL, value TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS runshape_registry_key ON runshape_registry(key)`);
  return connect(db);
}

// Reading an existing pin must not initialize a schema or publish a release.
export function pinnedComposition(db: Database, process: string) {
  const existing = connect(db);
  return existing.load(existing.resume(process).composition);
}

function connect(db: Database) {
  const select = db.query<{ value: string }, [string]>("SELECT value FROM runshape_registry WHERE key=? ORDER BY id");
  const insert = db.query("INSERT INTO runshape_registry(key,value) VALUES (?,?)");
  return registry({
    atomic: run => db.transaction(run).immediate(),
    read: key => select.all(key).map(row => row.value),
    append: (key, value) => { insert.run(key, value); },
  });
}
