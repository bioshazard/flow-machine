#!/usr/bin/env bun
import { realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import {
  applyContextPolicy, applyPolicy, assertHarnessCompatible, compositionId, type CatalogSkill, type Harness,
} from "../lib/runshape/core/index.ts";
import { inspectHarness } from "./harness.ts";
import { read, readDefinition, readPrompt } from "./prompts.ts";

const usage = `bun scripts/compose.ts --discover ROOT [--cwd DIR]   Preview available guidance and skills
bun scripts/compose.ts DEFINITION.json SLOT [options]
  --use FILE       Start with a previously extracted harness
  --use sha256:… --catalog CATALOG.sqlite
                   Use this exact harness release without modifications
  --recipe FILE    Resolve a prompt recipe against components/ beside it
  --policy FILE    Narrow the resulting tools, delegates and call budget
  --context FILE   Narrow history inheritance and optional context sections
  --agents FILE    Append project guidance before skills (repeatable)
  --skill NAME     Inject a skill on every call (repeatable). Without discovery, use
                   .agents/skills/NAME/SKILL.md or an explicit path to SKILL.md
  --discover ROOT  Resolve names using Pi inside this trusted workspace
  --cwd DIR        Select a directory under ROOT for guidance (default .)
  --inherit        Append discovered guidance before explicit --agents files
  --available-skill NAME  Advertise a discovered skill for load_skill (repeatable)
  --manual-skill NAME     Pin a discovered skill for a human to invoke (repeatable)
  --extract        Print just the resulting harness instead of the composition`;

function skill(name: string) {
  if (basename(name) === "SKILL.md") return read(name);
  if (!/^[\w-][\w.-]*$/.test(name)) throw new Error(`Expected a skill name or path to SKILL.md: ${name}`);
  return read(join(".agents", "skills", name, "SKILL.md"));
}

async function workspace(root: string, cwd?: string) {
  if (!root || cwd === "") throw new Error("Expected a workspace directory.");
  const { discover } = await import("./pi").catch(error => {
    if (error.code === "ERR_MODULE_NOT_FOUND") {
      throw new Error("Install Pi discovery with (cd scripts/pi && bun install --frozen-lockfile).");
    }
    throw error;
  });
  return discover(root, cwd);
}

export async function compose(args: string[]) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      use: { type: "string", multiple: true },
      catalog: { type: "string", multiple: true },
      recipe: { type: "string" },
      policy: { type: "string" },
      context: { type: "string" },
      agents: { type: "string", multiple: true },
      skill: { type: "string", multiple: true },
      "available-skill": { type: "string", multiple: true },
      "manual-skill": { type: "string", multiple: true },
      discover: { type: "string" },
      cwd: { type: "string" },
      inherit: { type: "boolean" },
      extract: { type: "boolean" },
    },
  });
  const { discover, cwd, ...selection } = values;
  const available = values["available-skill"] ?? [], manual = values["manual-skill"] ?? [];
  if (discover === undefined && (cwd !== undefined || values.inherit || available.length || manual.length)) {
    throw new Error("--cwd, --inherit, --available-skill and --manual-skill require --discover ROOT.");
  }
  if (!positionals.length && discover !== undefined && !Object.keys(selection).length) {
    return workspace(discover, cwd);
  }
  if (positionals.length !== 2) throw new Error(usage);
  const [file, slot] = positionals;
  const release = readDefinition(file, slot);
  const original = release.bindings[slot];
  if ((values.use?.length ?? 0) > 1 || (values.catalog?.length ?? 0) > 1) {
    throw new Error("Supply --use and --catalog at most once each.");
  }
  const use = values.use?.[0], catalog = values.catalog?.[0];
  let base: Harness = original;
  if (catalog !== undefined || use?.startsWith("sha256:")) {
    if (!catalog || !use) throw new Error("Expected --use sha256:… with --catalog CATALOG.sqlite.");
    if (discover !== undefined || values.agents || values.skill || values.recipe !== undefined ||
        values.policy !== undefined || values.context !== undefined) {
      throw new Error("Cannot modify a pinned harness. Use --use FILE to derive a variant.");
    }
    base = inspectHarness(catalog, use).harness;
  } else if (use !== undefined) base = JSON.parse(read(use));
  if (use !== undefined) assertHarnessCompatible(base, original);
  const prompt = values.recipe === undefined ? base : readPrompt(base, values.recipe);
  const granted = values.policy === undefined ? prompt : applyPolicy(prompt, JSON.parse(read(values.policy)));
  let h = values.context === undefined ? granted : applyContextPolicy(granted, JSON.parse(read(values.context)));

  // Only selected text enters the release. Pi metadata grants no permissions.
  const agents = values.agents ?? [], inject = values.skill ?? [];
  let skills: string[];
  if (discover !== undefined) {
    if (!values.inherit && !inject.length && !available.length && !manual.length) {
      throw new Error("Select --inherit or --skill, --available-skill or --manual-skill to capture workspace files.");
    }
    const found = await workspace(discover, cwd);
    const root = realpathSync(discover);
    if (values.inherit) agents.unshift(...found.agents.map(path => join(root, path)));
    function lookup(name: string) {
      const match = found.skills.find(entry => entry.name === name);
      if (!match) throw new Error(`Unknown workspace skill: ${name}`);
      return match;
    }
    skills = inject.map(name => read(join(root, lookup(name).path)));
    function capture(name: string, mode: CatalogSkill["mode"]): CatalogSkill {
      const { description, path, disableModelInvocation } = lookup(name);
      if (mode === "available" && disableModelInvocation) {
        throw new Error(`Skill ${name} disables model invocation. Use --manual-skill or --skill.`);
      }
      return { name, description, mode, body: read(join(root, path)) };
    }
    const catalog = [...available.map(name => capture(name, "available")), ...manual.map(name => capture(name, "manual"))];
    if (catalog.length) h = { ...h, skillCatalog: [...(h.skillCatalog ?? []), ...catalog] };
  } else skills = inject.map(skill);
  if (agents.length) h = { ...h, agents: [...(h.agents ?? []), ...agents.map(read)] };
  if (skills.length) h = { ...h, skills: [...h.skills, ...skills] };
  release.bindings[slot] = h;
  compositionId(release);
  return values.extract ? h : release;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  try {
    console.log(args.includes("--help") ? usage : JSON.stringify(await compose(args), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
