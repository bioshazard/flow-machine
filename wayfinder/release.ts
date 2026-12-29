import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { compile } from "@earendil-works/pi-schema";
import {
  assertHarnessCompatible, compositionId, digest, loadSkillTool, modelSize, systemPrompt,
  type CatalogSkill, type Composition, type Harness, type ModelAlias, type ToolDefinition, type Reasoning,
} from "../lib/runshape/core/index.ts";
import { bindGraph, bindHarness, type Session } from "../lib/runshape/sdk/index.ts";
import { sourceTree } from "../lib/runshape/source/index.ts";
import type { Executor, Invocation, Invoke, ObserveWorker } from "./application/ports.ts";
import { runWorker } from "./application/worker.ts";
import { inputs, isReview, schemas, validateDiscussion, validateGrill, validateInterview, validateScout, validateSpecReview, validateStandards, validateTickets, type Job, type Output, type Slot } from "./domain/contracts.ts";
import { ResearchExhausted, validateResearch } from "./domain/planning.ts";
import { validateLogic, validateUI } from "./domain/prototypes.ts";
import { deliberate, entrySkill, instructions, profiles, reviewSkill, sizes, skills, type Profile } from "./recipes.ts";

export type Tuning = {
  profile?: Profile;
  budget?: BudgetProfile;
  planning?: "continuous" | "projected";
  planningCache?: "process" | "default";
  implementCache?: "process" | "default";
  sizes?: Partial<Record<Slot, ModelAlias>>;
  reasoning?: Partial<Record<Slot, Reasoning>>;
};

function skill(name: string, references: boolean, slot?: Slot) {
  const dir = name === "grilling" ? "productivity" : "engineering";
  const files = ["SKILL.md"];
  if (name === "prototype") {
    if (slot !== "ui") files.push("LOGIC.md");
    if (slot !== "logic") files.push("UI.md");
  }
  if (references && name === "tdd") files.push("tests.md", "mocking.md");
  // Proposing a note needs the formats, including in the shared library and lazy catalog.
  if (name === "domain-modeling" && slot !== "plan") files.push("ADR-FORMAT.md", "GLOSSARY-FORMAT.md");
  return files.map(file => readFileSync(resolve(import.meta.dir, "vendor/skills", dir, name, file), "utf8")).join("\n");
}

// Only these supporting skills can be requested by the model. The host supplies the primary skill.
function available(slot: Slot, lazy: boolean) {
  if (slot === "implement") return lazy ? ["tdd", "codebase-design"] : ["codebase-design"];
  if (slot === "interview" && lazy) return ["grilling", "domain-modeling"];
}

function catalogSkill(name: string): CatalogSkill {
  const body = skill(name, false);
  const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(body);
  const meta = header && Bun.YAML.parse(header[1]) as Record<string, unknown>;
  if (meta?.name !== name || typeof meta.description !== "string" || meta["disable-model-invocation"]) {
    throw new Error("Invalid available skill: " + name);
  }
  return { name, description: meta.description, mode: "available", body };
}

// Reuse roles across distinct, pinned context and permission boundaries.
type BindingSlot = Slot | "smallBuild" | "liveDiscuss";
const slots: BindingSlot[] = [...Object.keys(inputs) as Slot[], "smallBuild", "liveDiscuss"];
const planningSlots: BindingSlot[] = ["plan", "grill", "interview", "spec", "slice", "smallBuild"];
const reviewers = ["specReview", "standardsReview"] as const;
const role = (key: BindingSlot): Slot => key === "smallBuild" ? "implement" : key === "liveDiscuss" ? "discuss" : key;

// The pinned executable owns the dispatch policy for each run budget.
const budgets = {
  standard: { wallMs: 3_600_000, implementationWorkers: 2 },
  generous: { wallMs: 14_400_000, implementationWorkers: 4 },
};
export type BudgetProfile = keyof typeof budgets;

export function budgetProfile(name: string): BudgetProfile {
  if (name !== "standard" && name !== "generous") throw new Error("Choose a standard or generous budget.");
  return name;
}

function harnessLimits(budget: BudgetProfile, key: BindingSlot, tools: number): Harness["limits"] {
  const generous = budget === "generous";
  return {
    wallMs: generous ? 3_600_000 : 900_000,
    tokens: generous ? 10_000_000 : key === "implement" ? 1_500_000 : 600_000,
    tokenAccounting: "exclude-cache-reads",
    toolCalls: !tools ? 0 : generous ? 400 : key === "research" ? 120 : 80,
  };
}

// A new default can select either profile. A saved release may narrow its
// allowance, but cannot grant itself more than its profile permits.
export function pinnedBudget(composition: Composition) {
  const budget = composition.limits.wallMs === budgets.generous.wallMs ? "generous" : "standard";
  if (composition.limits.wallMs > budgets[budget].wallMs) throw new Error("Unsupported run budget.");
  for (const key of slots) {
    const { tools, limits } = composition.bindings[key];
    const maximum = harnessLimits(budget, key, tools.length);
    if (limits.wallMs > maximum.wallMs || limits.tokens > maximum.tokens || limits.toolCalls > maximum.toolCalls) {
      throw new Error("Unsupported harness budget for " + key + ".");
    }
  }
  return { name: budget, implementationWorkers: budgets[budget].implementationWorkers } as const;
}

const source = sourceTree(resolve(import.meta.dir, ".."));

const prompts = [resolve(import.meta.dir, "recipes.ts")];

function projectSlot(slot: Slot) {
  return slot === "scout" || slot === "spec" || slot === "implement";
}

export function release(version: string, tools: (slot: Slot) => ToolDefinition[], tuning: Tuning = {}): Composition {
  const name = tuning.profile ?? "reference";
  const budget = budgetProfile(tuning.budget ?? "standard");
  const recipe = profiles[name];
  const graph: Composition["graph"] = {
    ...source.executable(resolve(import.meta.dir, "compose.ts"), prompts), entrypoint: "wayfinder", slots: {},
    execution: { build: "background", research: "background" },
  };
  const bindings: Record<string, Harness> = {};
  const gate = source.sourceId(import.meta.path, prompts);
  const library = recipe.skills === "shared" ? [...new Set(Object.values(skills).flat())].map(id => skill(id, false)) : undefined;
  for (const key of slots) {
    const slot = role(key);
    const output = digest(schemas[slot]);
    graph.slots[key] = { input: digest(inputs[slot]), result: output };
    const review = isReview(slot);
    const planning = planningSlots.includes(key);
    // Fresh workers can reuse their tool-loop prefix without inheriting the interview.
    const cache = key === "implement" ? tuning.implementCache !== "default"
      : planning || key === "scout" ? tuning.planningCache !== "default" : recipe.cache;
    const reasoning = tuning.reasoning?.[slot] ?? (deliberate.has(slot) ? "high" : undefined);
    const projection = Object.keys(inputs[slot].properties!).filter(k => k !== "slot");
    if (recipe.project && projectSlot(slot)) projection.push("project");
    const lazy = available(slot, recipe.skills === "lazy");
    const preload = skills[slot].filter(id => !lazy?.includes(id));
    const grants = key === "liveDiscuss" ? []
      : slot === "discuss" ? tools(slot).filter(tool => ["search_host_tools", "call_host_tool"].includes(tool.name))
      : review ? tools(slot).filter(tool => tool.name === "read_review_file" ||
        (slot === "specReview" && tool.name === "read_decision"))
      : lazy ? [...tools(slot), loadSkillTool] : tools(slot);
    bindings[key] = {
      ...graph.slots[key], output, gate, model: modelSize(tuning.sizes?.[slot] ?? sizes[slot]),
      ...(reasoning && { reasoning }),
      ...(cache && { promptCache: "process" }),
      instructions: instructions(slot, version, recipe, grants.some(tool => tool.name === "call_host_tool")),
      skills: !skills[slot].length ? [] : library ?? preload.map(id => {
        const body = skill(id, recipe.references, slot);
        if (id === "ask-matt") return entrySkill(body);
        return review && id === "code-review" ? reviewSkill(slot, body) : body;
      }),
      ...(lazy && { skillCatalog: lazy.map(catalogSkill) }),
      tools: grants,
      delegates: slot === "implement" && grants.some(t => t.name === "review_change") ? [...reviewers]
        : ["interview", "plan", "grill"].includes(slot) && grants.some(t => t.name === "scout_project") ? ["scout"] : [],
      context: planning && tuning.planning !== "projected" ? "session" : "fresh", projection,
      limits: harnessLimits(budget, key, grants.length),
    };
  }
  return { graph, bindings, segmentation: "one user command or research job per run", limits: { wallMs: budgets[budget].wallMs, transitions: 256, artifacts: 0 } };
}

export function install(host: Composition, pinned: Composition, execute: Executor, onWorker: ObserveWorker = () => () => {}) {
  type Context = Invocation & { session: Session };
  for (const slot of slots) {
    if (!pinned.bindings[slot] || !pinned.graph.slots[slot]) {
      throw new Error(`Saved composition lacks ${slot}. Resume with its matching executable or start a new effort.`);
    }
  }
  const budget = pinnedBudget(pinned);
  if (digest(host.graph.execution ?? {}) !== digest(pinned.graph.execution ?? {})) {
    throw new Error("Incompatible execution lifetimes. Resume with the matching executable.");
  }
  // Pin continuity together. The workflow scopes each session to its own task.
  const context = pinned.bindings.interview.context;
  if ((context !== "session" && context !== "fresh") || planningSlots.some(slot => pinned.bindings[slot].context !== context)) {
    throw new Error("Incompatible planning context.");
  }
  function binding(key: BindingSlot) {
    const slot = role(key);
    const { skillCatalog: _, ...allowed } = host.bindings[key];
    if (planningSlots.includes(key)) allowed.context = context;
    const saved = pinned.bindings[key];
    // A new default cannot silently change what a resumed process sees.
    const required = allowed.projection!.filter(key => key !== "project");
    const projection = projectSlot(slot) ? [...required, "project"] : required;
    const tools = allowed.tools.filter(t => t.name !== loadSkillTool.name);
    const names = saved.skillCatalog?.map(s => s.name) ?? [];
    if (saved.skillCatalog?.some(s => s.mode !== "available") ||
        ![true, false].some(lazy => digest(names) === digest(available(slot, lazy) ?? []))) {
      throw new Error("Installed skill catalog differs from the role's grants.");
    }
    if (saved.skillCatalog) tools.push(loadSkillTool);
    if (host.limits.wallMs !== pinned.limits.wallMs) allowed.limits = harnessLimits(budget.name, key, tools.length);
    assertHarnessCompatible(saved, { ...allowed, projection, tools });
    if (digest(saved.tools) !== digest(tools) || digest(saved.delegates) !== digest(allowed.delegates) ||
        digest(saved.projection?.filter(key => key !== "project") ?? []) !== digest(required)) {
      throw new Error("Installed tools, delegation or context differ from the release.");
    }
    const output = compile(schemas[slot]).check;
    return bindHarness<Job, Output<Slot>, Output<Slot>, Context>(key, {
      contract: allowed, input: compile(inputs[slot]).check, output, result: output,
      async execute(h, hooks, job, { session, cwd, readDecision, readPlanningTicket, readReviewFile, reviewChange, planning, onSource }) {
        const axis = job.slot;
        // Keep citations local to this invocation. An agent cannot invent a
        // source by editing its input or quoting a file read on a prior turn.
        const sources = job.slot === "standardsReview" ? structuredClone(job.standards) : undefined;
        const read = readReviewFile && (axis === "standardsReview" || axis === "specReview") &&
          h.tools.some(t => t.name === "read_review_file") && (async (path?: string) => {
            const text = await readReviewFile(axis, path);
            if (path) sources?.push({ path, text });
            return text;
          });
        const canScout = h.delegates.includes("scout");
        const canReview = axis === "implement" && h.tools.some(t => t.name === "review_change") &&
          reviewers.every(slot => h.delegates.includes(slot));
        // Independent sources can overlap. Keep a single reader (and any
        // authorization prompt) active per source within this invocation.
        const pending = new Map<string | undefined, Promise<void>>();
        const reports: (Output<"scout"> | undefined)[] = [];
        async function scout(question: string, signal: AbortSignal, source?: string) {
          const stop = AbortSignal.any([hooks.signal, signal]);
          const position = reports.length;
          reports.push(undefined);
          const prior = pending.get(source);
          const done = Promise.withResolvers<void>();
          pending.set(source, done.promise);
          try {
            if (prior) await prior;
            stop.throwIfAborted();
            const worker = { slot: "scout" as const, ...(source && { source }) };
            const result = await runWorker({ signal: stop, onWorker }, worker,
              () => invoker(session, stop)({ ...worker, question }));
            if (source && result.kind !== "blocked") reports[position] = result;
            return result;
          } finally {
            done.resolve();
          }
        }
        const result = await execute(job, systemPrompt(h), h.model, cwd, hooks.signal, hooks, {
          limits: h.limits,
          ...(read && { readReviewFile: read }),
          ...(canReview && reviewChange && { reviewChange }),
          reasoning: h.reasoning, project: h.projection?.includes("project"),
          ...(h.context === "session" && planning && { planning }),
          ...(h.skillCatalog && { skills: h.skillCatalog.map(({ name, body }) => ({ name, body })) }),
          ...(readDecision && h.tools.some(t => t.name === "read_decision") && { readDecision }),
          ...(readPlanningTicket && h.tools.some(t => t.name === "read_planning_ticket") && { readPlanningTicket }),
          ...(canScout && { scout }),
        });
        // Present findings in request order, regardless of completion order.
        for (const report of reports) if (report !== undefined) onSource?.(report);
        if (sources && output(result) && "observations" in result) validateStandards(sources, result.findings);
        return { output: result };
      },
      gate(value, _artifacts, job) {
        if (job.slot === "specReview") validateSpecReview(job, value as Output<"specReview">);
        if (job.slot === "scout") validateScout(value as Output<"scout">);
        if (job.slot === "discuss") validateDiscussion(job, value as Output<"discuss">);
        if (job.slot === "interview") validateInterview(job, value as Output<"interview">);
        if (job.slot === "research") validateResearch(value as Output<"research">);
        if (job.slot === "grill") validateGrill(job, value as Output<"grill">);
        if ("states" in value) validateLogic(value);
        if ("variants" in value) validateUI(value);
        if ("tickets" in value) validateTickets(value.tickets);
        return value;
      },
    });
  }
  const calls = new Map(slots.map(slot => [slot, binding(slot)]));
  const installed = compositionId(pinned);
  const start = bindGraph(host, [...calls.values()]);
  function invoker(session: Session, signal: AbortSignal): Invoke {
    return async <J extends Job>(job: J, options?: Invocation) => {
      const key = job.slot === "implement" && job.conversation && !job.correction && !job.recovery && options?.planning
        ? "smallBuild" : job.slot === "discuss" && job.situation === "live" ? "liveDiscuss" : job.slot;
      const receipt = await calls.get(key)!(session, job, signal, { ...options, session });
      if (receipt.status === "exhausted" && job.slot === "research") throw new ResearchExhausted(receipt.reason);
      if (receipt.status === "exhausted" && job.slot === "implement" && !job.recovery) {
        throw new Error(receipt.reason + " Unfinished edits were discarded. Resuming retries this assignment from a clean checkout.");
      }
      if (receipt.status !== "completed") throw new Error(receipt.reason);
      // bindGraph and the slot's result validator guarantee this pairing.
      return receipt.value as Output<J["slot"]>;
    };
  }
  return {
    budget,
    session(options: Parameters<typeof start>[0]) {
      // The graph can host several profiles. Only this composition passed the grants above.
      if (options.pin.composition !== installed) throw new Error("Load the installed composition.");
      return start(options);
    },
    invoker,
  };
}
