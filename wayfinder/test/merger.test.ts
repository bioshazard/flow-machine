import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Job, Worker } from "../application/ports.ts";
import { open } from "../compose.ts";
import { implement, project, spec, tickets } from "./subscriptions.ts";

const plan = [
  tickets[0], { ...tickets[1], dependsOn: [] },
  { id: "C", title: "Cancellation receipt", body: "State when paid access ends.", dependsOn: ["A"] },
];
const assignment = { ...spec, body: spec.body + "\nInclude the access cutoff in the cancellation receipt." };
const question = "Should the receipt show the cutoff?";
const answer = "Yes, show the exact cutoff.";

// Both changes pass independently, but they append to the same source file.
// B waits for A to release C. C stays in flight while Git tries to combine B.
function rehearsal(pause?: "merger" | "sibling" | "resolved") {
  const p = project();
  const startedC = Promise.withResolvers<void>();
  const merging = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<void>();
  const activity: Worker[] = [];
  const jobs: Extract<Job, { slot: "implement" }>[] = [];
  const paths = new Set<string>();
  const start = () => open({
    ...p, id: "merger", model: "scripted", check: [process.execPath, "check.js"],
    quickCheck: [process.execPath, "-e", `
      import * as s from "./subscription.js";
      import assert from "node:assert/strict";
      const paid = { renew: true, paidUntil: 30 };
      const cancelled = { ...paid, renew: false };
      if (s.cancel) assert.deepEqual(s.cancel(paid), cancelled);
      if (s.undo) assert.deepEqual(s.undo(cancelled, 29), paid);
    `],
    onWorker(worker) {
      activity.push(worker);
      return outcome => { if ("question" in outcome) asked.resolve(); };
    },
    async executor(job, _, _model, cwd) {
      switch (job.slot) {
        case "interview": return { kind: "spec", text: spec.title };
        case "spec": return assignment;
        case "slice": return { tickets: plan };
        case "discuss": return { kind: "answer", text: answer };
        case "implement": {
          jobs.push(job);
          paths.add(cwd!);
          if (job.recovery?.kind === "merge") {
            merging.resolve();
            const file = join(cwd!, "subscription.js");
            const conflicted = readFileSync(file, "utf8");
            expect(conflicted).toContain("<<<<<<<");
            expect(conflicted).toContain("const cancel");
            expect(conflicted).toContain("const undo");
            if (pause === "merger" && !job.clarifications) return { kind: "question", text: question };
            if ((pause === "sibling" || pause === "resolved") && !job.clarifications) {
              await asked.promise;
              if (pause === "sibling") return { kind: "blocked", text: "Could not reconcile the two changes." };
            }
            writeFileSync(file, conflicted.replace(/^(<<<<<<<|=======|>>>>>>>).*\n/gm, ""));
          } else if (job.ticket.id === "C") {
            startedC.resolve();
            await merging.promise;
            if ((pause === "sibling" || pause === "resolved") && !job.clarifications) return { kind: "question", text: question };
            writeFileSync(join(cwd!, "receipt.js"), "export const receipt = s => 'Access ends at ' + s.paidUntil;");
          } else {
            if (job.ticket.id === "B") await startedC.promise;
            implement(cwd!, job.ticket.id);
          }
          return { kind: "candidate", text: "Ready to verify." };
        }
        case "standardsReview": return { summary: "OK", findings: [], observations: [] };
        case "specReview": return { summary: "OK", question: "", findings: [] };
      }
    },
  });
  let app = start();
  const approve = (revision: string) => app.turn({ type: "approve", revision, build: true });
  return {
    ...p, activity, jobs, paths,
    async build() {
      const tests = await app.turn({ type: "say", text: assignment.title });
      const result = await app.turn({ type: "confirmTesting", id: tests.testingId! });
      return approve(result.revision!);
    },
    async answer() {
      app.close();
      p.git("gc", "--prune=now", "--quiet");
      app = start();
      expect((await app.turn({ type: "resume" })).phase).toBe("decision");
      const proposal = await app.turn({ type: "say", text: answer });
      return approve(proposal.revision!);
    },
    [Symbol.dispose]() { app.close(); p[Symbol.dispose](); },
  };
}

test("a fresh merger reconciles two verified subscriptions while the receipt worker continues", async () => {
  using f = rehearsal();
  const result = await f.build();
  expect(result.phase).toBe("delivered");
  const [a, b, c] = result.integrated;
  expect(result.integrated.map(t => t.id)).toEqual(["A", "B", "C"]);
  expect(f.activity).toMatchObject([
    { ticketId: "A", parent: f.base }, { ticketId: "B", parent: f.base },
    { ticketId: "C", parent: a.commit }, { ticketId: "B", parent: a.commit, recovery: "merge" },
    { slot: "standardsReview", head: c.commit }, { slot: "specReview", head: c.commit },
  ]);
  expect(f.paths.size).toBe(4);
  expect(f.jobs.at(-1)).toMatchObject({
    tickets: plan, ticket: plan[1], parent: a.commit,
    recovery: { kind: "merge", base: f.base, candidate: b.worker!.commit, diagnostic: expect.stringContaining("subscription.js") },
  });
  expect(f.git("rev-parse", b.commit + "^")).toBe(a.commit);
  expect(f.git("rev-parse", c.commit + "^")).toBe(b.commit);
  expect(f.git("show", c.commit + ":receipt.js")).toContain("paidUntil");
  expect(result.checks).toContain("subscription checks passed");
  expect(f.git("rev-parse", "HEAD")).toBe(f.base);
  expect(f.git("for-each-ref", "refs/wayfinder/")).toBe("");
  expect(f.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
}, 20_000);

test("a checked resolution survives a sibling question without paying for a second merger", async () => {
  using f = rehearsal("resolved");
  const paused = await f.build();
  expect(paused.phase).toBe("decision");
  const resolved = paused.prepared![0];
  expect(resolved).toMatchObject({ id: "B", parent: paused.head, worker: { base: f.base } });
  const result = await f.answer();
  expect(result.phase).toBe("delivered");
  expect(result.integrated[1]).toEqual({ id: "B", commit: resolved.candidate, worker: resolved.worker! });
  expect(f.jobs.filter(j => j.recovery)).toHaveLength(1);
}, 20_000);

for (const who of ["merger", "sibling"] as const) {
  test(who + " question during a failed merge survives reconnect alongside the checked candidate", async () => {
    using f = rehearsal(who);
    const paused = await f.build();
    expect(paused).toMatchObject({ phase: "decision", decision: { ticketId: who === "merger" ? "B" : "C", question } });
    if (who === "sibling") expect(paused.message).toContain("Could not reconcile");
    expect(paused.integrated.map(t => t.id)).toEqual(["A"]);
    const original = paused.prepared!.find(t => t.id === "B")!.candidate;
    const result = await f.answer();
    expect(result.phase).toBe("delivered");
    expect(result.integrated[1].worker?.commit).toBe(original);
    expect(f.jobs.filter(j => j.ticket.id === "B" && !j.recovery)).toHaveLength(1);
    expect(f.jobs.filter(j => j.recovery).at(-1)).toMatchObject({
      recovery: { kind: "merge", candidate: original }, clarifications: [{ question, answer }],
    });
  }, 20_000);
}
