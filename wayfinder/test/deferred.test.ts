import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitIntegration } from "../adapters/git.ts";
import { canResumeVerification } from "../application/implementation.ts";
import type { Job, Ticket } from "../application/ports.ts";
import { open } from "../compose.ts";
import { benchmarkProject, testing } from "./subscriptions.ts";

// Either half of this rename breaks the import. Together they pass.
const spec = { title: "Rename active", body: "Use isActive throughout without changing expiry.", testing };
const batches: Ticket[] = [
  { id: "export", title: "Rename the export", body: "Export isActive.", dependsOn: [], verification: "deferred" },
  { id: "caller", title: "Migrate callers", body: "Use isActive in checks.", dependsOn: [], verification: "deferred" },
  { id: "verify", title: "Verify the rename", body: "Run the project checks.", dependsOn: ["export", "caller"], verification: "integrate" },
];

function scenario(mode: "crash" | "repair" | "ordinary" | "plan") {
  const p = benchmarkProject();
  const workers: string[] = [], steps: string[] = [];
  const reviews: Extract<Job, { slot: "specReview" | "standardsReview" }>[] = [];
  let crash = mode === "crash", repair = false;
  const start = () => open({
    ...p, id: "rename", model: "scripted", check: [process.execPath, "check.js"],
    onStep(step) { steps.push(step); return () => {}; },
    integration(options) {
      const git = gitIntegration(options);
      return { ...git, async advance(...args) {
        await git.advance(...args);
        if (crash) { crash = false; throw new Error("Interrupted after Git advance"); }
      } };
    },
    async executor(job, _, _model, cwd, _signal, _hooks, options) {
      switch (job.slot) {
        case "interview": return { kind: "spec", text: spec.title };
        case "spec": return spec;
        case "slice": return { tickets: mode === "ordinary" ? batches.slice(0, 2).map(({ verification, ...t }) => t) : batches };
        case "implement": {
          const id = job.ticket.id;
          workers.push(id);
          if (job.ticket.verification) expect(options?.reviewChange).toBeUndefined();
          const file = join(cwd!, id === "caller" ? "check.js" : "subscription.js");
          let source = readFileSync(file, "utf8").replaceAll("active", "isActive");
          if (job.recovery) {
            if (!repair) return { kind: "blocked", text: "Repair interrupted." };
            source = source.replace("now <=", "now <");
          } else if (mode === "repair") source = source.replace("now <", "now <=");
          writeFileSync(file, source);
          return { kind: "candidate", text: "Renamed" };
        }
        case "specReview": reviews.push(job); return { summary: "OK", findings: [], question: "" };
        case "standardsReview": reviews.push(job); return { summary: "OK", findings: [], observations: [] };
      }
    },
  });
  let app = start();
  return {
    ...p, workers, steps, reviews,
    get app() { return app; },
    async approve() {
      const tests = await app.turn({ type: "say", text: spec.title });
      const plan = await app.turn({ type: "confirmTesting", id: tests.testingId! });
      return app.turn({ type: "approve", revision: plan.revision!, build: mode !== "plan" });
    },
    resume() { repair = true; app.close(); app = start(); return app.turn({ type: "resume" }); },
    [Symbol.dispose]() { app.close(); p[Symbol.dispose](); },
  };
}

test("an unverified batch survives the Git/checkpoint gap and only the combined commit reaches reviewers", async () => {
  using f = scenario("crash");
  await expect(f.approve()).rejects.toThrow("Interrupted after Git advance");
  const first = f.git("rev-parse", f.app.branch);
  expect(f.app.state().intent?.candidate).toBe(first);
  expect(f.steps).not.toContain("check");
  expect(f.reviews).toHaveLength(0);
  const result = await f.resume();
  expect(result.phase).toBe("delivered");
  expect(result.integrated.map(t => t.commit)).toEqual([first, result.head!]);
  expect(f.git("rev-parse", result.head! + "^")).toBe(first);
  expect(f.workers.sort()).toEqual(["caller", "export"]);
  expect(f.steps).not.toContain("verifyCandidate");
  expect(f.steps.filter(step => step === "check")).toHaveLength(1);
  expect(f.reviews).toHaveLength(2);
  for (const review of f.reviews) {
    expect(review).toMatchObject({ head: result.head, verifiedCommits: [], deferredCommits: result.integrated });
  }
  expect(f.app.tickets.read("delivery", "verify")).toMatchObject({ status: "resolved", commit: result.head });
}, 20_000);

test("the last batch cannot release review or resolve verification on red, even after a restart", async () => {
  using f = scenario("repair");
  const stopped = await f.approve();
  expect(stopped.phase).toBe("blocked");
  expect(canResumeVerification(stopped)).toBe(true);
  expect(f.reviews).toHaveLength(0);
  expect(f.app.tickets.read("delivery", "caller")?.status).toBe("integrated");
  expect(f.app.tickets.read("delivery", "verify")?.status).toBe("open");
  const result = await f.resume();
  expect(result.phase).toBe("delivered");
  expect(f.steps.filter(step => step === "check")).toHaveLength(3);
  expect(f.steps.filter(step => step === "verifyCandidate")).toHaveLength(1);
  expect(f.reviews).toHaveLength(2);
  expect(f.reviews[0]).toMatchObject({
    deferredCommits: stopped.integrated, verifiedCommits: [{ commit: result.head }], head: result.head,
  });
  expect(f.app.tickets.read("delivery", "verify")).toMatchObject({ status: "resolved", commit: result.head });
}, 20_000);

test("the same broken batches without explicit deferral cannot land", async () => {
  using f = scenario("ordinary");
  expect(await f.approve()).toMatchObject({ phase: "blocked", integrated: [] });
  expect(f.steps).toContain("verifyCandidate");
  expect(f.steps).not.toContain("integrate");
  expect(f.reviews).toHaveLength(0);
}, 20_000);

test("a deferred batch without dependencies still cannot be dispatched as a standalone ticket", async () => {
  using f = scenario("plan");
  expect((await f.approve()).phase).toBe("planned");
  const ticket = f.app.tickets.read("delivery", "export");
  if (ticket?.kind !== "delivery") throw Error("Missing assignment");
  expect(f.app.tickets.readAssignment(ticket.reference)).toBeUndefined();
});
