import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { gitIntegration } from "../wayfinder/adapters/git.ts";
import { CheckFailure } from "../wayfinder/application/ports.ts";
import { open } from "../wayfinder/compose.ts";
import { implement, project, testing } from "../wayfinder/test/subscriptions.ts";
import type { Observation, Recording, Scenario } from "./contract.ts";

// Only the model responses are scripted. Observe the actual worker inputs,
// branch advances and full project checks, without recording their contents.
export async function record(scenario: Scenario): Promise<Recording> {
  using p = project();
  const observations: Observation[] = [];
  const start = (resume = false) => open({
    ...p, id: "conformance", model: "scripted", resume,
    quickCheck: [process.execPath, "-e", "await import('./subscription.js')"],
    check: [process.execPath, "check.js"],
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
  async function plan(text: string) {
    const result = await app.turn({ type: "say", text });
    if (result.phase !== "approval" || !result.revision) throw new Error("Expected a proposal.");
    return result.revision;
  }
  function approve(revision: string, build: boolean) {
    observations.push({ kind: "approval", revision, build });
    return app.turn({ type: "approve", revision, build });
  }
  try {
    const first = await plan("Let customers cancel renewal.");
    const revision = scenario === "stale" ? await plan("Cancel renewal and preserve paid access.") : first;
    if (scenario === "resume") {
      await approve(revision, false);
      await app.close();
      app = start(true);
      const saved = app.state();
      if (saved.phase !== "planned" || saved.revision !== revision) throw new Error("Plan did not survive reopen.");
      observations.push({ kind: "planned" });
    }
    const result = await approve(first, true).catch(error => {
      if (scenario !== "stale" || !(error instanceof Error) || error.message !== "Stale approval.") throw error;
    });
    if (!result) observations.push({ kind: "returned", outcome: "rejected" });
    else {
      if (result.phase !== "delivered" && result.phase !== "blocked") throw new Error("Unexpected phase: " + result.phase);
      observations.push({ kind: "returned", outcome: result.phase, head: result.head });
    }
    return { revision, observations };
  } finally {
    await app.close();
  }
}
