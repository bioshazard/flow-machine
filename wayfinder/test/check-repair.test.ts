import { expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { open } from "../compose.ts";
import { gitIntegration } from "../adapters/git.ts";
import { canRecheckRepair } from "../application/implementation.ts";
import { CheckFailure, CheckInterrupted, type Job, type Worker } from "../application/ports.ts";
import { implement, project, testing } from "./subscriptions.ts";

// A syntax check passes even if the cancellation code forgets to stop renewal.
function scenario(mode: "question" | "still broken" | "missing check" | "after correction" | "unchanged" | "cancel", ...failures: Error[]) {
  const p = project();
  const caller = new AbortController();
  const checked: string[] = [];
  const attempts: Extract<Job, { slot: "implement" }>[] = [];
  const activity: Worker[] = [];
  const question = "Should paid access continue?";
  const start = () => open({
    ...p, id: "check-repair", model: "scripted",
    check: mode === "missing check" ? [join(p.repo, "missing")] : [process.execPath, "check.js"],
    quickCheck: [process.execPath, "-e", "await import('./subscription.js')"],
    integration(options) {
      const git = gitIntegration(options);
      return { ...git, async inspect(base, head, signal) {
        checked.push(head);
        const failure = failures.shift();
        if (failure) throw failure;
        return git.inspect(base, head, signal);
      } };
    },
    onWorker(worker) { activity.push(worker); return () => {}; },
    async executor(job, _, _model, cwd) {
      switch (job.slot) {
        case "interview": return { kind: "small", text: "Turn off renewal when a customer cancels.", testing };
        case "discuss": return { kind: "answer", text: job.conversation.at(-1)!.text };
        case "implement": {
          attempts.push(job);
          const path = join(cwd!, "subscription.js");
          if (job.recovery) {
            if (mode === "cancel") {
              caller.abort(new Error("Interrupted debugger"));
              caller.signal.throwIfAborted();
            }
            if (mode === "unchanged") return { kind: "unchanged", text: "Cannot reproduce." };
            if (mode === "question" && !job.clarifications) return { kind: "question", text: question };
            if (mode === "still broken") appendFileSync(path, "// Still failing\n");
            else {
              writeFileSync(path, "export const active = (s, now) => now < s.paidUntil;\n");
              implement(cwd!, "A");
              if (mode === "after correction") appendFileSync(path, "// Keep paid access\n");
            }
          } else if (job.correction) {
            writeFileSync(path, "// Keep paid access\nexport const cancel = s => s;\n");
          } else if (mode === "after correction" || mode === "unchanged" || mode === "cancel") implement(cwd!, "A");
          else appendFileSync(path, "export const cancel = s => s;\n");
          return { kind: "candidate", text: job.ticket.title };
        }
        case "standardsReview": return { summary: "Checked", observations: [], findings: [] };
        case "specReview": return { summary: "Checked", question: "",
          findings: mode === "after correction" && !job.focus
            ? [{ requirementQuote: testing[0].catches, detail: "Explain paid access." }] : [] };
      }
    },
  });
  let app = start();
  const approve = (revision: string) => app.turn({ type: "approve", revision, build: true }, caller.signal);
  return {
    ...p, attempts, checked, activity, question, approve,
    get app() { return app; },
    async build() { return approve((await app.turn({ type: "say", text: "Support cancellation" })).revision!); },
    async reopen() { await app.close(); app = start(); return app.turn({ type: "resume" }); },
    [Symbol.dispose]() { app.close(); p[Symbol.dispose](); },
  };
}

const io = new CheckInterrupted("io", "disk error", "Check interrupted.");

test("an I/O interruption retries once on the same commit before either reviewer runs", async () => {
  using f = scenario("unchanged", io);
  const result = await f.build();
  expect(result.phase).toBe("delivered");
  expect(f.checked).toEqual([result.head!, result.head!]);
  expect(f.activity.map(w => w.slot)).toEqual(["implement", "standardsReview", "specReview"]);
}, 20_000);

test("persistent I/O interruptions pause without editing and a timeout waits for explicit resume", async () => {
  using f = scenario("unchanged", io, io, new CheckInterrupted("timeout", "time limit", "Check interrupted."));
  const blocked = await f.build();
  expect(blocked).toMatchObject({ phase: "blocked", diagnostics: "disk error" });
  expect(blocked.message).toContain("recheck this commit");
  expect(f.checked).toHaveLength(2);
  expect(await f.reopen()).toMatchObject({ phase: "blocked", diagnostics: "time limit" });
  expect(f.checked).toHaveLength(3);
  expect(f.activity.map(w => w.slot)).toEqual(["implement"]);
  expect(await f.reopen()).toMatchObject({ phase: "delivered", head: blocked.head });
  expect(f.checked).toEqual(Array(4).fill(blocked.head));
  expect(f.attempts).toHaveLength(1);
}, 20_000);

test("an interrupted or unconfirmed repair rechecks the existing commit before another edit", async () => {
  for (const mode of ["unchanged", "cancel"] as const) {
    using f = scenario(mode, io, new CheckFailure("assertion failed"));
    if (mode === "cancel") await expect(f.build()).rejects.toThrow("Interrupted debugger");
    else expect((await f.build()).phase).toBe("blocked");
    const pending = f.app.state();
    expect(pending.repair).toEqual({ head: pending.head!, diagnostic: "assertion failed" });
    expect(pending.reviews).toBeUndefined();
    expect(canRecheckRepair(pending)).toBe(true);
    const candidate = { id: pending.fix!.id, parent: pending.head!, candidate: "saved" };
    expect(canRecheckRepair({ ...pending, prepared: [candidate] })).toBe(false);
    expect(canRecheckRepair({ ...pending, intent: candidate })).toBe(false);
    expect(await f.reopen()).toMatchObject({ phase: "delivered", head: pending.head });
    expect(f.checked).toEqual(Array(3).fill(pending.head));
    expect(f.attempts).toHaveLength(2);
  }
}, 20_000);

test("a fresh debugger can ask a question and resume on the exact failed commit", async () => {
  using f = scenario("question");
  const paused = await f.build();
  expect(paused).toMatchObject({ phase: "decision", decision: { question: f.question }, repair: { head: paused.head } });
  expect(paused.reviews).toBeUndefined();
  const debug = f.attempts[1];
  expect(debug).toMatchObject({ parent: paused.head, tickets: paused.tickets,
    recovery: { kind: "check", diagnostic: expect.stringContaining("renew") } });
  expect(debug.conversation).toBeUndefined();
  expect(debug.correction).toBeUndefined();
  expect(f.activity[0]).toMatchObject({ slot: "implement", continuesInterview: true });
  expect(f.activity[1]).not.toHaveProperty("continuesInterview");
  expect((await f.reopen()).decision).toEqual(paused.decision);
  const amended = await f.app.turn({ type: "say", text: "Yes, until expiry." });
  expect(f.attempts).toHaveLength(2);
  const result = await f.approve(amended.revision!);
  expect(result).toMatchObject({ phase: "delivered", repaired: true, checks: "subscription checks passed" });
  expect(result.repair).toBeUndefined();
  expect(f.attempts[2]).toMatchObject({ parent: paused.head, clarifications: amended.clarifications });
  expect(f.activity.filter(w => w.slot === "implement" && w.recovery === "check")).toHaveLength(2);
  expect(f.git("rev-parse", result.head! + "^")).toBe(paused.head!);
  expect(result.reviews).toHaveLength(1);
  expect(f.app.tickets.list()).toMatchObject([{ id: "small", status: "resolved" }]);
}, 20_000);

test("a second failing full check blocks without an automatic loop or a second edit on resume", async () => {
  using f = scenario("still broken");
  const stopped = await f.build();
  expect(stopped).toMatchObject({ phase: "blocked", repaired: true });
  expect(stopped.message).toContain("after one repair");
  expect((await f.reopen()).phase).toBe("blocked");
  expect(f.attempts).toHaveLength(2);
  expect(f.app.state().reviews).toBeUndefined();
  expect(f.app.tickets.list()).toMatchObject([{ id: "small", status: "integrated" }]);
}, 20_000);

test("failure to launch the full check does not commission edits", async () => {
  using f = scenario("missing check");
  expect(await f.build()).toMatchObject({ phase: "blocked", message: "Check could not start." });
  expect(f.attempts).toHaveLength(1);
});

test("repairing a regression from a correction keeps verification focused on the original finding", async () => {
  using f = scenario("after correction");
  const result = await f.build();
  expect(result).toMatchObject({ phase: "delivered", corrected: true, repaired: true });
  expect(f.attempts.map(j => j.recovery?.kind ?? j.correction)).toEqual([undefined, "required", "check"]);
  expect(f.activity.filter(w => w.slot === "standardsReview")).toHaveLength(1);
  expect(result.reviews?.at(-1)).toMatchObject({ head: result.head, focus: { spec: result.head } });
}, 20_000);
