import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { digest, type Composition } from "../lib/runshape/core/index.ts";
import type { Trace } from "../lib/runshape/sdk/index.ts";
import { gitIntegration } from "../wayfinder/adapters/git.ts";
import { toolDefinitions } from "../wayfinder/adapters/pi.ts";
import { CheckFailure, type Command } from "../wayfinder/application/ports.ts";
import { open } from "../wayfinder/compose.ts";
import { release, type Tuning } from "../wayfinder/release.ts";
import { implement, project, testing } from "../wayfinder/test/subscriptions.ts";
import type { Observation, Scenario, TracedRecording } from "./contract.ts";

const version = "local";
const quickCheck = [process.execPath, "-e", "await import('./subscription.js')"];
const check = [process.execPath, "check.js"];

export function definition(tuning: Tuning = {}): Composition {
  return release(version, slot => toolDefinitions(slot, [], undefined, check, quickCheck), tuning);
}

function identity(starts: Trace[]) {
  function field(key: "composition" | "environment" | "graph") {
    const value = starts[0]?.[key];
    if (typeof value !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value) || starts.some(s => s[key] !== value)) {
      throw new Error("Missing or inconsistent run.start " + key);
    }
    return value;
  }
  return { composition: field("composition"), environment: field("environment"), graph: field("graph") };
}

// Only the model responses are scripted. Observe the actual worker inputs,
// branch advances and full project checks, without recording their contents.
export async function record(scenario: Scenario, tuning: Tuning = {}, fault?: "save-starts-build"): Promise<TracedRecording> {
  if (fault && scenario !== "resume") throw new Error("Only resume includes a plan-only request.");
  using p = project();
  const observations: Observation[] = [];
  const starts: Trace[] = [];
  const start = (resume = false) => open({
    ...p, id: "conformance", model: "scripted", resume, version, tuning, quickCheck, check,
    onTrace(event) {
      if (event.type === "run.start") starts.push(event);
    },
    integration(options) {
      const git = gitIntegration(options);
      return {
        ...git,
        async advance(...args) {
          await git.advance(...args);
          observations.push({ kind: "land", head: p.git("rev-parse", options.branch) });
        },
        async inspect(base, head, signal) {
          try {
            const result = await git.inspect(base, head, signal);
            observations.push({ kind: "check", head, passed: true });
            return result;
          } catch (error) {
            if (error instanceof CheckFailure) observations.push({ kind: "check", head, passed: false });
            throw error;
          }
        },
      };
    },
    async executor(job, _, _model, cwd) {
      switch (job.slot) {
        case "interview": return { kind: "small", text: job.conversation.at(-1)!.text, testing };
        case "implement":
          observations.push({ kind: "implement", revision: job.approved.revision });
          if (scenario === "blocked" || scenario === "repair") {
            // The fast import passes even when cancellation leaves renewal on.
            const edit = job.recovery
              ? `cancel = s => ({ ...s, renew: ${scenario === "blocked"} });`
              : "export let cancel = s => s;";
            appendFileSync(join(cwd!, "subscription.js"), edit + "\n");
          } else implement(cwd!, "A");
          return { kind: "candidate", text: job.ticket.title };
        case "standardsReview":
          observations.push({ kind: "review", head: job.head, axis: "standards" });
          return { summary: "Checked", observations: [], findings: [] };
        case "specReview":
          observations.push({ kind: "review", head: job.head, axis: "spec" });
          return { summary: "Checked", question: "", findings: [] };
        default: throw new Error("Unexpected worker: " + job.slot);
      }
    },
  });
  let app = start();
  function turn(command: Command) {
    const before = starts.length;
    return app.turn(command).finally(() => {
      if (starts.length !== before + 1) throw new Error("Expected one run.start per fixture turn.");
    });
  }
  async function plan(text: string) {
    const result = await turn({ type: "say", text });
    if (result.phase !== "approval" || !result.revision) throw new Error("Expected a proposal.");
    return result.revision;
  }
  function approve(revision: string, build: boolean) {
    observations.push({ kind: "approval", revision, build });
    // The faulty host changes the command after recording the operator's choice.
    return turn({ type: "approve", revision, build: build || fault === "save-starts-build" });
  }
  try {
    const first = await plan("Let customers cancel renewal.");
    const revision = scenario === "stale" ? await plan("Cancel renewal and preserve paid access.") : first;
    if (scenario === "resume" && !fault) {
      await approve(revision, false);
      await app.close();
      app = start(true);
      const saved = app.state();
      if (saved.phase !== "planned" || saved.revision !== revision) throw new Error("Plan did not survive reopen.");
      observations.push({ kind: "planned" });
    }
    const result = await approve(first, !fault).catch(error => {
      if (scenario !== "stale" || !(error instanceof Error) || error.message !== "Stale approval.") throw error;
    });
    if (!result) observations.push({ kind: "returned", outcome: "rejected" });
    else {
      if (result.phase !== "delivered" && result.phase !== "blocked") throw new Error("Unexpected phase: " + result.phase);
      observations.push({ kind: "returned", outcome: result.phase, ...(result.head && { head: result.head }) });
    }
    const processId = starts[0]?.process;
    if (typeof processId !== "string" || !processId || starts.some(s => s.process !== processId)) {
      throw new Error("Expected one Wayfinder process across all turns.");
    }
    const reference = digest({ processId, runs: starts.map(s => s.run), revision, observations });
    return { revision, observations, ...identity(starts), reference };
  } finally {
    await app.close();
  }
}
