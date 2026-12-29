import type { Database } from "bun:sqlite";
import type { Trace } from "../../lib/runshape/sdk/index.ts";
import { sqliteRegistry } from "../../lib/runshape/sqlite/index.ts";

// Keep a review's release and the IDs that resolve it in the same file.
export function reviewTrace(db: Database) {
  db.exec("CREATE TABLE IF NOT EXISTS review_trace (id INTEGER PRIMARY KEY, run TEXT NOT NULL, event TEXT NOT NULL)");
  const append = db.query("INSERT INTO review_trace (run, event) VALUES (?, ?)");
  return {
    registry: sqliteRegistry(db),
    emit(event: Trace) { append.run(event.run, JSON.stringify(event)); },
  };
}
