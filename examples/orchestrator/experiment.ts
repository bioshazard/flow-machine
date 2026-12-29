// Offline wiring exercise. Only the model is scripted. No OAuth or live model calls.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  contentText, createFauxCore, fauxAssistantMessage as reply, fauxToolCall, getSystemMessageText,
} from "@earendil-works/pi-ai";
import { createPi } from "../../lib/index.ts";
import { compositionId, digest, type Composition, type Evidence } from "../../lib/runshape/core/index.ts";
import { measureTrace, sumUsage } from "../../lib/runshape/eval/index.ts";
import type { Trace } from "../../lib/runshape/sdk/index.ts";
import { gitEnvironment } from "../../lib/subagents/adapters/git.ts";
import { openStore } from "../granularity-gradient/database.ts";
import type { Item } from "../granularity-gradient/gradient.ts";
import { factoryDefinition } from "./definition.ts";
import { runFactory } from "./factory.ts";
import { deliveries } from "./sqlite.ts";

const task: Item = {
  id: 1, kind: "ready", status: "active", title: "Export the account ID",
  criteria: ["Copy the exact ID from source.txt into export.txt with a single final newline."],
};
const cases = [{ name: "plain", input: "42" }, { name: "padded", input: "007" }];
const treatment = "Keep numeric identifiers as text, including leading zeroes.";
export const model = "faux-exporter";
export const exactID = "Compare the exported digits with the literal ID in the criterion, including leading zeroes.";
const limits = { maxItems: 1 };

export function scriptedPi(mode: "delivery" | "review" = "delivery") {
  const provider = createFauxCore({ api: "faux", models: [{ id: model }] });
  const call = (name: string, args: Record<string, string>) =>
    reply(fauxToolCall(name, args, { id: name }), { stopReason: "toolUse" });
  if (mode === "delivery") provider.setResponses([
    call("read", { path: "source.txt" }),
    ({ messages }) => {
      const system = messages[0], result = messages.at(-1);
      if (system?.role !== "system" || result?.role !== "toolResult" || result.isError) throw new Error("Read failed.");
      const id = contentText(result.content).trim();
      // Respond to the prompt and real tool result. The provider never sees the arm.
      const output = getSystemMessageText(system).includes(treatment) ? id : Number(id);
      return call("write", { path: "export.txt", content: output + "\n" });
    },
    call("check", { name: "whitespace" }),
    reply('{"decision":"candidate","summary":"Exported the ID."}'),
  ]);
  provider.appendResponses([
    ({ messages }) => {
      const system = messages[0], input = messages.at(-1);
      if (system?.role !== "system" || input?.role !== "user") throw new Error("Missing review input.");
      const { diff, item } = JSON.parse(contentText(input.content));
      const digits = /^\+(\d+)$/m.exec(diff)?.[1];
      const strict = getSystemMessageText(system).includes(exactID);
      const expected = /ID (\d+)/.exec(item.criteria[0])?.[1];
      const met = !!digits && (!strict || digits === expected);
      return reply(JSON.stringify({
        decision: met ? "approve" : "changes_requested", summary: strict ? "Checked exact ID." : "Checked numeric format.",
        checks: [{ met, evidence: strict ? `Expected ${expected}, got ${digits}.` : digits ?? "No digits found." }],
      }));
    },
  ]);
  return async (requested?: string) => {
    if (requested !== model) throw new Error("Expected the pinned offline model.");
    return createPi(provider.getModel(), provider.streamSimple);
  };
}

export function fixture(root: string, source: string, item = task) {
  const repo = join(root, "repo"), path = join(root, "gradient.sqlite");
  const date = "2000-01-01T00:00:00Z";
  const env = {
    ...gitEnvironment(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_AUTHOR_NAME: "fixture", GIT_COMMITTER_NAME: "fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const git = (args: string[], input?: Buffer) => execFileSync("git", args, { cwd: repo, encoding: "utf8", env, input });
  mkdirSync(repo);
  git(["init", "-q", "--template=", "--object-format=sha1"]);
  writeFileSync(join(repo, "source.txt"), source);
  git(["add", "source.txt"]);
  git(["commit", "-qm", "fixture"]);
  const store = openStore(path, "fixture");
  try {
    store.commit({ revision: 0, items: [item] });
  } finally { store.close(); }
  return { repo, path, git, base: git(["rev-parse", "HEAD"]).trim() };
}

export function trialUsage(events: Trace[]) {
  const { jobs, ...usage } = measureTrace(events);
  return usage;
}

async function trial(composition: Composition, assignment: string, { name, input }: typeof cases[number]) {
  const root = mkdtempSync(join(tmpdir(), "export-"));
  try {
    const expected = input + "\n";
    const { repo, path, git, base } = fixture(root, expected);
    const { pin, report, runs } = await runFactory({
      repo, path, project: "fixture", artifacts: join(root, "runs"),
      connect: scriptedPi(), composition, assignment, request: assignment, limits,
    });
    if (pin.composition !== compositionId(composition) || pin.assignment !== assignment) {
      throw new Error("Unexpected experiment assignment.");
    }
    const job = report.jobs[0], artifact = job?.work?.artifact;
    // Score the captured bytes against the initial tree independently of review.
    let actual: string | null = null;
    if (artifact) {
      const patch = readFileSync(artifact.patch);
      const hash = createHash("sha256").update(patch).digest("hex");
      if (artifact.base !== base || artifact.sha256 !== hash) throw new Error("Patch identity mismatch.");
      git(["apply", "--cached"], patch);
      if (git(["diff", "--cached", "--name-status", base]) === "A\texport.txt\n" &&
          git(["ls-files", "--stage", "export.txt"]).startsWith("100644 ")) actual = git(["show", ":export.txt"]);
    }
    const store = deliveries(repo, path, "fixture");
    try {
      return {
        name, base, pin, runs, stop: report.stop, failure: job?.work?.failure ?? null, tokens: report.tokens,
        usage: trialUsage(store.trace(pin.process)),
        patch: artifact?.sha256 ?? null, approved: job?.outcome === "reviewed",
        expected, actual, verified: actual === expected,
      };
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}

export async function experiment({ plainOnly = false } = {}) {
  const dataset = plainOnly ? cases.filter(row => row.name === "plain") : cases;
  const control = factoryDefinition({ worker: model, reviewer: model });
  const candidate = structuredClone(control);
  candidate.bindings.implement.instructions += "\n" + treatment;
  const arms = { control, candidate };
  const manifest = {
    dataset, task, evaluator: digest(readFileSync(import.meta.path, "utf8")), scope: "terminal_process" as const,
    environment: { bun: Bun.version, git: execFileSync("git", ["--version"], { encoding: "utf8" }).trim() },
    state: "fresh repository and SQLite per assignment", assignment: "all cases paired in order", seed: null,
    limits, acceptance: "all cases reviewed and byte-exact", costs: "faux token estimates",
    compositions: { control: compositionId(control), candidate: compositionId(candidate) },
  };
  const id = digest(manifest);
  async function evaluate(arm: keyof typeof arms) {
    const composition = arms[arm];
    const trials = [];
    for (const row of dataset) trials.push(await trial(composition, digest({ id, arm, name: row.name }), row));
    const passed = trials.filter(t => t.approved && t.verified).length;
    const totals = sumUsage(trials.map(t => t.usage));
    const evidence: Evidence = {
      scope: manifest.scope, evaluatedAt: Date.now(),
      composition: manifest.compositions[arm], evaluator: manifest.evaluator,
      decision: passed === dataset.length ? "accept" : "reject", reference: digest({ id, trials }),
    };
    return {
      composition, passed, failed: trials.length - passed,
      blocked: trials.filter(t => t.stop === "blocked" && !t.failure).length,
      workerFailures: trials.filter(t => t.failure).length,
      falseApprovals: trials.filter(t => t.approved && !t.verified).length,
      tokens: totals.tokens, totals, evidence, trials,
    };
  }
  const [a, b] = await Promise.all([evaluate("control"), evaluate("candidate")]);
  if (a.trials.some((t, i) => t.base !== b.trials[i].base)) throw new Error("Unpaired fixture commits.");
  return { id, manifest, control: a, candidate: b };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--plain-only")) {
    console.error("Usage: bun examples/orchestrator/experiment.ts [--plain-only]");
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify(await experiment({ plainOnly: args[0] === "--plain-only" }), null, 2));
  }
}
