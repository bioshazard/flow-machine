import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { snapshotArtifact } from "../../lib/artifacts.ts";
import type { ArtifactGrant, ArtifactInfo } from "../application/ports.ts";

const name = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export function artifactCatalog(grants: readonly ArtifactGrant[]): readonly ArtifactInfo[] {
  const ids = new Set<string>();
  return Object.freeze(grants.map(({ id, ticket, digest, files, bytes }) => {
    if (typeof id !== "string" || !name.test(id) || ids.has(id) || typeof ticket !== "string" || !name.test(ticket) ||
        !/^sha256:[a-f0-9]{64}$/.test(digest) || !Number.isSafeInteger(files) || files < 1 ||
        !Number.isSafeInteger(bytes) || bytes < 0) throw new Error("Invalid or duplicate artifact grant.");
    ids.add(id);
    return Object.freeze({ id, ticket, digest, files, bytes });
  }));
}

// Only the operator can register sources, outside the project. Never resolve
// paths from a ticket, a tracked file or a tool argument.
export function projectArtifacts(dir: string): ArtifactGrant[] {
  const path = join(dir, "artifacts.json");
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return [];
  const invalid = "Expected a local artifact list with an ID, ticket, absolute directory and pinned digest.";
  if (!info.isFile() || info.size > 64_000) throw new Error(invalid);
  let records;
  try { records = JSON.parse(readFileSync(path, "utf8")); }
  catch { throw new Error(invalid); }
  if (!Array.isArray(records) || records.length > 8) throw new Error(invalid);
  return records.map(entry => {
    if (typeof entry?.id !== "string" || !name.test(entry.id) || typeof entry.ticket !== "string" || !name.test(entry.ticket) ||
        typeof entry.root !== "string" || !isAbsolute(entry.root) ||
        typeof entry.digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(entry.digest)) throw new Error(invalid);
    return { id: entry.id, ticket: entry.ticket, ...snapshotArtifact(entry.root, entry.digest) };
  });
}
