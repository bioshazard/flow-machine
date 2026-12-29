// Live only when invoked as a CLI. One fresh implement invocation per frozen ticket.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { workflowProfile } from "../../lib/index.ts";
import { digest, memoryRegistry, type Reasoning } from "../../lib/runshape/core/index.ts";
import { measureTrace } from "../../lib/runshape/eval/index.ts";
import type { Trace } from "../../lib/runshape/sdk/index.ts";
import { gitIntegration } from "../adapters/git.ts";
import { piExecutor, toolDefinitions } from "../adapters/pi.ts";
import { install, release } from "../release.ts";
import { verifyCandidate } from "./benchmark.ts";
import { comparison } from "./subscriptions.ts";
import { replayFixture } from "./replay-fixture.ts";

const defaults = workflowProfile();
const profiles = {
  sol: defaults.large, terra: defaults.medium, luna: defaults.small,
  "luna-xhigh": { ...defaults.small, reasoning: "xhigh" },
} as const;
type Target = { model: string; reasoning: Reasoning };
const check = [Bun.which("node")!, "--permission", "--allow-fs-read=.", "check.js"];
const verifier = digest([readFileSync(new URL("./benchmark.ts", import.meta.url), "utf8"), check.slice(1)]);

export async function replay(ticket: "A" | "B", target: Target, connect?: Parameters<typeof piExecutor>[1]) {
  using fixture = replayFixture(ticket);
  const { repo, dir, job } = fixture;
  const git = gitIntegration({ repo, artifacts: dir, branch: "wayfinder/replay", check });
  assert.equal(await git.base(), job.parent);
  const registry = memoryRegistry();
  const composition = release("local", toolDefinitions, { ...comparison, profile: "keyed" });
  const pin = registry.start(crypto.randomUUID(), { composition: registry.publish(composition, "replay") });
  const executor = piExecutor(repo, connect, check);
  const runtime = install(composition, registry.load(pin.composition), executor);
  const events: Trace[] = [];
  const session = runtime.session({
    pin, composition, input: job, modelSizes: { ...defaults, large: target }, emit: e => events.push(e),
  });
  const signal = AbortSignal.any([session.signal, AbortSignal.timeout(300_000)]);
  const invoke = runtime.invoker(session, signal);
  let stage = "prepare";
  let failure: string | undefined;
  const before = performance.now();
  try {
    const commit = await git.prepare(job.parent, job.ticket.title, async cwd => {
      stage = "worker";
      const result = await invoke(job, { cwd });
      if (result.kind !== "candidate") {
        stage = "blocked";
        throw new Error("Worker declined the ticket");
      }
      stage = "check";
    }, signal);
    stage = "verification";
    await verifyCandidate(repo, job.parent, commit, ticket === "B");
  } catch (error) {
    failure = signal.aborted ? "timeout" : stage;
    if (import.meta.main) console.error(ticket, target.model, failure, error instanceof Error ? error.message : "failed");
  } finally {
    session.close(failure ? "failed" : "completed");
    executor.close();
  }
  const wallMs = Math.round(performance.now() - before);
  const { jobs, ...usage } = measureTrace(events);
  const start = events.find(e => e.type === "harness.start");
  assert.ok(start && jobs.length === 1 && start.slot === "implement", "Replay must invoke exactly one worker");
  assert.ok(start.model === target.model && start.reasoning === target.reasoning, "Unexpected resolved profile");
  const request = events.find(e => e.type === "call.start" && e.kind === "model")?.request ?? null;
  assert.ok(typeof request === "string" || (failure && request === null), "Missing first request");
  const checks = jobs[0].tools.filter(tool => tool.name === "check").map(tool => tool.status);
  return {
    ticket, parent: job.parent, revision: job.approved.revision, workload: digest(job),
    composition: pin.composition, harness: start.harness, verifier, request,
    model: start.model, reasoning: start.reasoning, verified: !failure, failure,
    wallMs, ...usage, redGreen: checks.includes("failed") && checks.at(-1) === "completed",
  };
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (!args.length || args.some(name => !Object.hasOwn(profiles, name))) {
    throw new Error("Pass sol, terra, luna or luna-xhigh in trial order. Each runs two live jobs.");
  }
  for (const name of args) {
    for (const ticket of ["A", "B"] as const) {
      console.error(name, ticket);
      const row = await replay(ticket, profiles[name as keyof typeof profiles]);
      console.log(JSON.stringify(row));
      if (!row.verified) process.exitCode = 1;
    }
  }
}
