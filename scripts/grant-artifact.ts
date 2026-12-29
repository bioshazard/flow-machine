import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { snapshotArtifact } from "../lib/artifacts.ts";
import { artifactCatalog } from "../wayfinder/adapters/artifacts.ts";
import { projectState } from "../wayfinder/compose.ts";

const [checkout, ticket, id, source, expected, ...extra] = Bun.argv.slice(2);
if (!checkout || !ticket || !id || !source || extra.length) {
  throw new Error("Usage: bun scripts/grant-artifact.ts CHECKOUT TICKET ID SOURCE_DIRECTORY [sha256:DIGEST]");
}
const { dir } = projectState(checkout);
const root = resolve(source);
const [grant] = artifactCatalog([{ id, ticket, ...snapshotArtifact(root, expected) }]);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const path = join(dir, "artifacts.json");
const record = { id, ticket, root, digest: grant.digest };
try {
  writeFileSync(path, JSON.stringify([record], null, 2) + "\n", { flag: "wx", mode: 0o600 });
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  throw new Error("Existing grants unchanged. To add this entry, edit " + path + "\n" + JSON.stringify(record));
}
console.log("Registered", id, "for ticket", ticket, "in", path);
console.log(grant.files, "files,", grant.bytes, "bytes,", grant.digest);
