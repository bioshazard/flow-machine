import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Note } from "../domain/documents.ts";
import { documents } from "./documents.ts";

let cwd: string;
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), "documents-")); });
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const term: Note = { kind: "term", context: "", title: "Cancellation", body: "A request to stop renewal.\n_Avoid_: Termination" };
const adr: Note = { kind: "adr", context: "", title: "Own the renewal clock", body: "We schedule cancellations locally because the vendor can change." };
const map = "- [Billing](./src/billing/GLOSSARY.md): tracks payments\n";
const read = (file: string) => readFileSync(join(cwd, file), "utf8");

test("documents are lazy and an identical proposal makes no change", async () => {
  expect(await documents(cwd, [])).toEqual([]);
  expect(readdirSync(cwd)).toEqual([]);
  expect(await documents(cwd, [term])).toEqual(["GLOSSARY.md"]);
  expect(readdirSync(cwd)).toEqual(["GLOSSARY.md"]);
  expect(read("GLOSSARY.md")).toBe("# Glossary\n\n## Language\n\n**Cancellation**:\n" + term.body + "\n");
  expect(await documents(cwd, [term])).toEqual([]);
  const renewal = { ...term, title: "Renewal", body: "The next billing cycle." };
  expect(await documents(cwd, [renewal, { ...term, body: "A scheduled end to renewal." }])).toEqual(["GLOSSARY.md"]);
});

test("edit only the matching definition, retaining subgroups, inline style and other content", async () => {
  const before = "# Billing\n\n## Language\n\n### Changes\n\n**Cancellation**: Old.\n_Avoid_: Stop\n\n**Renewal**:\nAnother billing cycle.\n\n## Notes\n\n**Cancellation**: See policy.\n";
  writeFileSync(join(cwd, "GLOSSARY.md"), before);
  await documents(cwd, [term]);
  expect(read("GLOSSARY.md")).toBe(before.replace("Old.\n_Avoid_: Stop", term.body));
  writeFileSync(join(cwd, "GLOSSARY.md"), before.replace("**Renewal**", "**cancellation**"));
  await expect(documents(cwd, [term])).rejects.toThrow(/Ambiguous/);
});

test("map scopes terms and decisions while system decisions stay at the root", async () => {
  writeFileSync(join(cwd, "GLOSSARY-MAP.md"), map);
  for (const invalid of [term, { ...adr, context: "unlisted" }]) {
    await expect(documents(cwd, [invalid])).rejects.toThrow(/context/);
  }
  const context = "src/billing";
  const path = "docs/adr/0001-own-the-renewal-clock.md";
  expect(await documents(cwd, [{ ...term, context }, { ...adr, context }, adr])).toEqual([
    "src/billing/GLOSSARY.md", context + "/" + path, path,
  ]);
  expect(read("src/billing/GLOSSARY.md")).toStartWith("# Billing\n");
  expect(read(context + "/" + path)).toBe(read(path));
  expect(read("GLOSSARY-MAP.md")).toBe(map);
});

test("append decisions after the highest number, never overwrite a previous decision", async () => {
  mkdirSync(join(cwd, "docs/adr"), { recursive: true });
  writeFileSync(join(cwd, "docs/adr/0012-first.md"), "# First\n");
  await documents(cwd, [adr, { ...adr, title: "Keep history" }]);
  const path = "docs/adr/0013-own-the-renewal-clock.md";
  expect(read("docs/adr/0014-keep-history.md")).toStartWith("# Keep history\n");
  expect(await documents(cwd, [adr])).toEqual([]);
  await expect(documents(cwd, [{ ...adr, body: "Changed." }])).rejects.toThrow(/already exists/);
  expect(read(path)).toBe("# " + adr.title + "\n\n" + adr.body + "\n");
});

test("tracked symlinks cannot redirect a read or write", async () => {
  for (const file of ["GLOSSARY-MAP.md", "GLOSSARY.md", "docs", "src"]) {
    const link = join(cwd, file);
    symlinkSync(cwd, link);
    if (file === "src") writeFileSync(join(cwd, "GLOSSARY-MAP.md"), map);
    const proposal = file === "docs" ? adr : file === "src" ? { ...term, context: "src/billing" } : term;
    await expect(documents(cwd, [proposal])).rejects.toThrow(/regular file|directory/);
    rmSync(link);
  }
  expect(readdirSync(cwd)).toEqual(["GLOSSARY-MAP.md"]);
});
