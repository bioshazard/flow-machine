import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { validate, type Backlog } from "./gradient.ts";

export type Snapshot = { revision: number; items: Backlog };
export type Store = ReturnType<typeof openStore>;

export function openDatabase(
  path = process.env.PI_GRADIENT_DB || join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "pi-xstate", "gradient.sqlite"),
) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS backlogs (
      project TEXT PRIMARY KEY, revision INTEGER NOT NULL, items TEXT NOT NULL
    );
  `);
  return db;
}

export function openStore(path?: string, project?: string) {
  return backlog(openDatabase(path), project);
}

export function backlog(db: Database, project = process.env.PI_PROJECT?.trim() || "default") {
  const select = db.query<{ revision: number; items: string }, [string]>(
    "SELECT revision, items FROM backlogs WHERE project = ?",
  );
  // Compare and swap in a single atomic statement. Never hold a lock during a model call.
  const insert = db.query("INSERT OR IGNORE INTO backlogs VALUES (?, 1, ?)");
  const update = db.query("UPDATE backlogs SET revision = revision + 1, items = ? WHERE project = ? AND revision = ?");
  return {
    project,
    read(): Snapshot {
      const row = select.get(project);
      if (!row) return { revision: 0, items: [] };
      const items: unknown = JSON.parse(row.items);
      validate(items);
      return { revision: row.revision, items };
    },
    commit({ revision, items }: Snapshot) {
      validate(items);
      const json = JSON.stringify(items);
      const result = revision === 0 ? insert.run(project, json) : update.run(json, project, revision);
      if (!result.changes) throw new Error("Backlog changed during planning. Reload and retry.");
      return revision + 1;
    },
    close: () => db.close(),
  };
}
