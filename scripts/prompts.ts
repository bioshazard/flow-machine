#!/usr/bin/env bun
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  canonical, compositionId, contextPolicyId, contextPolicyOf, policyId, policyOf, toolId,
  type Composition, type Harness,
} from "../lib/runshape/core/index.ts";
import { capturePrompt, componentId, promptId, resolvePrompt, type Component } from "../lib/runshape/prompts/index.ts";

const usage = `bun scripts/prompts.ts capture DEFINITION.json SLOT RECIPE.json
bun scripts/prompts.ts put DIRECTORY FILE
bun scripts/prompts.ts tool DIRECTORY TOOL.json
bun scripts/prompts.ts policy DEFINITION.json SLOT POLICY.json
bun scripts/prompts.ts context DEFINITION.json SLOT CONTEXT.json`;

// Preserve every character (including a BOM) and reject lossy UTF-8 decoding.
export const read = (file: string) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(file));

export function readDefinition(file: string, slot: string) {
  const release: Composition = JSON.parse(read(file));
  compositionId(release);
  if (!Object.hasOwn(release.bindings, slot)) throw new Error(`Unknown slot: ${slot}`);
  return release;
}

function componentPath(directory: string, id: string, kind: "text" | "tool") {
  return join(directory, "components", id.slice("sha256:".length) + (kind === "tool" ? ".json" : ".md"));
}

function put(directory: string, id: string, value: Component) {
  const file = componentPath(directory, id, typeof value === "string" ? "text" : "tool");
  const text = typeof value === "string" ? value : canonical(value) + "\n";
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeFileSync(file, text, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const stored = read(file);
    if (typeof value === "string" ? stored !== value : toolId(JSON.parse(stored)) !== id) {
      throw new Error(`Conflicting component: ${file}`);
    }
  }
}

export function readPrompt(base: Harness, file: string) {
  return resolvePrompt(base, JSON.parse(read(file)), (id, kind) => {
    const raw = read(componentPath(dirname(file), id, kind));
    return kind === "tool" ? JSON.parse(raw) : raw;
  });
}

function save<T>(file: string, value: T, identify: (value: T) => string) {
  const id = identify(value);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
  return id;
}

function prompts([command, ...args]: string[]) {
  if (["capture", "policy", "context"].includes(command) && args.length === 3) {
    const [source, slot, file] = args;
    const harness = readDefinition(source, slot).bindings[slot];
    if (command === "context") return save(file, contextPolicyOf(harness), contextPolicyId);
    if (command === "policy") return save(file, policyOf(harness), policyId);
    const recipe = capturePrompt(harness, (id, part) => put(dirname(file), id, part));
    return save(file, recipe, promptId);
  }
  if ((command === "put" || command === "tool") && args.length === 2) {
    const [directory, file] = args;
    const value = command === "tool" ? JSON.parse(read(file)) : read(file);
    const id = command === "tool" ? toolId(value) : componentId(value);
    put(directory, id, value);
    return id;
  }
  throw new Error(usage);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  try {
    console.log(args.includes("--help") ? usage : prompts(args));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
