import { lstatSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { mergeNotes, type Note } from "../domain/documents.ts";

// Only used inside a fresh, private checkout. Inspect every existing component
// before creating directories so a tracked symlink cannot redirect a write.
async function directory(root: string, parts: string[]) {
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) await mkdir(path);
    else if (!stat.isDirectory()) throw new Error(`Expected a directory at ${path}.`);
  }
  return path;
}

async function markdown(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Expected a regular file at ${path}.`);
  const text = await readFile(path, "utf8");
  if (/[\0\uFFFD]/.test(text)) throw new Error(`Expected UTF-8 Markdown at ${path}.`);
  return text;
}

async function glossary(dir: string, heading: string, { title, body }: Note) {
  const path = join(dir, "GLOSSARY.md");
  const before = await markdown(path);
  const eol = before?.includes("\r\n") ? "\r\n" : "\n";
  const lines = (before || `# ${heading}\n\n## Language\n`).split(/\r?\n/);
  const language = lines.findIndex(line => /^## Language\s*$/i.test(line)) + 1;
  const starts: number[] = [];
  for (let i = language; i < lines.length; i++) {
    if (language && /^#{1,2} /.test(lines[i])) break;
    if (/^\*\*([^*]+)\*\*:/.exec(lines[i])?.[1].toLowerCase() === title.toLowerCase()) starts.push(i);
  }
  if (starts.length > 1) throw new Error(`Ambiguous glossary term “${title}”.`);
  const entry = `**${title}**:`;
  if (starts.length) {
    const start = starts[0];
    let end = start + 1;
    while (lines[end]?.trim() && !/^(?:#|\*\*[^*]+\*\*:)/.test(lines[end])) end++;
    const inline = /\*\*:\s*\S/.test(lines[start]);
    lines.splice(start, end - start, ...(entry + (inline ? " " : "\n") + body).split("\n"));
  } else {
    // Keep new terms outside any existing subgroup and before unrelated sections.
    let at = language || lines.push("", "## Language");
    while (at < lines.length && !/^#/.test(lines[at])) at++;
    while (at && !lines[at - 1].trim()) at--;
    lines.splice(at, 0, "", entry, ...body.split("\n"));
    if (lines.at(-1)) lines.push("");
  }
  const after = lines.join(eol);
  if (after === before) return;
  await writeFile(path, after);
  return path;
}

async function decision(dir: string, { title, body }: Note) {
  const folder = await directory(dir, ["docs", "adr"]);
  const prose = `# ${title}\n\n${body}\n`;
  let highest = 0;
  for (const file of await readdir(folder)) {
    const number = /^(\d+)-.*\.md$/.exec(file);
    if (!number) continue;
    highest = Math.max(highest, Number(number[1]));
    const previous = (await markdown(join(folder, file)))?.replaceAll("\r\n", "\n");
    if (previous?.split("\n", 1)[0].trim().toLowerCase() !== "# " + title.toLowerCase()) continue;
    if (previous.trimEnd() === prose.trimEnd()) return;
    throw new Error(`Decision “${title}” already exists. Give a new decision its own title.`);
  }
  const slug = title.toLowerCase().slice(0, 72).replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "") || "decision";
  const name = String(highest + 1).padStart(4, "0") + "-" + slug + ".md";
  const path = join(folder, name);
  await writeFile(path, prose, { flag: "wx" });
  return path;
}

export async function documents(cwd: string, notes: readonly Note[]): Promise<string[]> {
  if (!notes.length) return [];
  if (!lstatSync(cwd).isDirectory()) throw new Error("Expected an isolated checkout.");
  const map = await markdown(join(cwd, "GLOSSARY-MAP.md"));
  const contexts = new Map<string, string>();
  if (map === undefined) contexts.set("", "Glossary");
  else for (const [, name, context] of map.matchAll(/\[([^\]\n]+)\]\((?:\.\/)?(?:([^()\n]+)\/)?GLOSSARY\.md\)/g)) {
    contexts.set(context ?? "", name);
  }
  const changed = new Set<string>();
  for (const proposal of mergeNotes(notes)) {
    const { kind, context } = proposal;
    const heading = contexts.get(context);
    if (!heading && (context || kind === "term")) throw new Error(`Unknown glossary context “${context}”.`);
    const dir = context ? await directory(cwd, context.split("/")) : cwd;
    const path = kind === "term" ? await glossary(dir, heading!, proposal) : await decision(dir, proposal);
    if (path) changed.add(relative(cwd, path));
  }
  return [...changed];
}
