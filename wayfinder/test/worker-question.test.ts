import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Job, Outcome } from "../application/ports.ts";
import { open } from "../compose.ts";
import { project, spec, testing, tickets } from "./subscriptions.ts";

test("a worker question keeps its checked sibling through reconnect and waits for fresh approval", async () => {
  using p = project();
  const question = "May I check the renewal flag through the billing API too?";
  const answer = "Keep these checks in the subscription library.";
  const asked = Promise.withResolvers<void>();
  const workers: Extract<Job, { slot: "implement" }>[] = [];
  const outcomes: Outcome[] = [];
  const start = () => open({
    ...p, id: "parallel", model: "scripted", check: ["true"],
    onWorker: () => outcome => {
      outcomes.push(outcome);
      if ("question" in outcome) asked.resolve();
    },
    async executor(job, _, _model, cwd) {
      switch (job.slot) {
        case "discuss": return { kind: "answer", text: job.conversation.at(-1)!.text };
        case "interview": return { kind: "spec", text: spec.title };
        case "spec": return spec;
        case "slice": return { tickets: tickets.map(t => ({ ...t, dependsOn: [] })) };
        case "implement":
          workers.push(job);
          if (job.ticket.id === "A" && !job.clarifications) {
            writeFileSync(join(cwd!, "draft"), "not ready");
            return { kind: "question", text: question };
          }
          if (job.ticket.id === "B") await asked.promise;
          writeFileSync(join(cwd!, job.ticket.id), job.ticket.title);
          return { kind: "candidate", text: "Done." };
        case "specReview":
          expect(job.clarifications).toEqual([{ question, answer }]);
          return { summary: "OK", findings: [], question: "" };
        case "standardsReview": return { summary: "OK", findings: [], observations: [] };
      }
    },
  });
  let app = start();
  try {
    const tests = await app.turn({ type: "say", text: spec.title });
    const plan = await app.turn({ type: "confirmTesting", id: tests.testingId! });
    const approve = (revision: string) => app.turn({ type: "approve", revision, build: true });
    const pause = await approve(plan.revision!);
    expect(pause).toMatchObject({ phase: "decision", decision: { question, ticketId: "A" }, integrated: [] });
    expect(pause.prepared).toMatchObject([{ id: "B" }]);
    const checked = pause.prepared![0].candidate;
    expect(outcomes).toEqual([{ status: "completed", question }, { status: "completed", candidate: checked }]);
    app.close();
    p.git("gc", "--prune=now", "--quiet");
    app = start();
    expect(await app.turn({ type: "resume" })).toMatchObject({ phase: "decision", decision: pause.decision });
    const amended = await app.turn({ type: "say", text: answer });
    expect(amended.phase).toBe("approval");
    expect(amended.revision).not.toBe(plan.revision);
    expect(amended.message).toContain(answer);
    await expect(approve(plan.revision!)).rejects.toThrow("Stale approval");
    expect(workers).toHaveLength(2);
    expect(p.git("branch", "--list")).toBe("* main");
    const result = await approve(amended.revision!);
    expect(result.phase).toBe("delivered");
    expect(result.integrated).toMatchObject([{ id: "B", commit: checked }, { id: "A" }]);
    expect(workers).toHaveLength(3);
    expect(workers[2]).toMatchObject({ ticket: { id: "A" }, clarifications: [{ question, answer }] });
    expect(p.git("diff", "--name-only", p.base, result.head!)).toBe("A\nB");
  } finally { app.close(); }
}, 20_000);

test("small work keeps the original reasoning and a temporary failure remains retryable", async () => {
  using p = project();
  const why = "Keep access through expiry because customers paid for that time.";
  let attempts = 0;
  const app = open({
    ...p, id: "direct", model: "scripted", check: ["true"],
    async executor(job, _, _model, cwd) {
      switch (job.slot) {
        case "discuss": return { kind: "answer", text: job.conversation.at(-1)!.text };
        case "interview": return { kind: "small", text: "Keep paid access.", testing };
        case "implement":
          attempts++;
          expect(job.conversation?.[0]).toEqual({ role: "user", text: why });
          if (attempts === 1) return { kind: "blocked", text: "Test service offline." };
          writeFileSync(join(cwd!, "policy"), why);
          return { kind: "candidate", text: "Done." };
        case "specReview": return { summary: "OK", findings: [], question: "" };
        case "standardsReview": return { summary: "OK", findings: [], observations: [] };
      }
    },
  });
  try {
    const plan = await app.turn({ type: "say", text: why });
    const blocked = await app.turn({ type: "approve", revision: plan.revision!, build: true });
    expect(blocked.phase).toBe("blocked");
    expect(blocked.message).toContain("Test service offline.");
    expect(blocked.decision).toBeUndefined();
    expect((await app.turn({ type: "resume" })).phase).toBe("delivered");
    expect(attempts).toBe(2);
  } finally { app.close(); }
});

test("a reviewer and a correction worker can each ask without losing the checked commit", async () => {
  using p = project();
  const review = { question: "Must the notice say when paid access ends?", answer: "Yes, include the cutoff." };
  const fix = { question: "Use the date or the exact time?", answer: "Use the exact time." };
  const outcomes: Outcome[] = [];
  const app = open({
    ...p, id: "correction", model: "scripted", check: ["true"],
    onWorker: () => outcome => outcomes.push(outcome),
    async executor(job, _, _model, cwd) {
      switch (job.slot) {
        case "discuss": return { kind: "answer", text: job.conversation.at(-1)!.text };
        case "interview": return { kind: "ticket", text: "Write a cancellation notice.", testing };
        case "implement":
          if (job.ticket.id === "ticket") writeFileSync(join(cwd!, "notice"), "Cancelled.");
          else if (job.clarifications?.length === 1) return { kind: "question", text: fix.question };
          else {
            expect(job.clarifications).toEqual([review, fix]);
            writeFileSync(join(cwd!, "notice"), "Cancelled. Access ends at 12:00.");
          }
          return { kind: "candidate", text: "Done." };
        case "specReview":
          if (!job.clarifications) return { question: review.question, summary: "Check wording.", findings: [] };
          if (job.clarifications.length === 2) {
            expect(job.focus).toEqual([`Spec · “${review.answer}” — Missing cutoff.`, expect.stringContaining("clarifications")]);
          }
          return { question: "", summary: "Notice reviewed.", findings: job.diff.includes("12:00")
            ? [] : [{ requirementQuote: review.answer, detail: "Missing cutoff." }] };
        case "standardsReview": return { summary: "OK", findings: [], observations: [] };
      }
    },
  });
  try {
    const say = (text: string) => app.turn({ type: "say", text });
    const approve = (revision: string) => app.turn({ type: "approve", revision, build: true });
    const first = await approve((await say("Write the cancellation notice.")).revision!);
    expect(first).toMatchObject({ phase: "decision", decision: { question: review.question } });
    expect(first.fix).toBeUndefined();
    expect(outcomes).toContainEqual({ status: "completed", question: review.question });
    const second = await approve((await say(review.answer)).revision!);
    expect(second).toMatchObject({ phase: "decision", decision: { question: fix.question, ticketId: "review-" + first.head } });
    expect(second.integrated).toEqual(first.integrated);
    const result = await approve((await say(fix.answer)).revision!);
    expect(result.phase).toBe("delivered");
    expect(result.integrated.map(t => t.id)).toEqual(["ticket", "review-" + first.head]);
  } finally { app.close(); }
});

test("declining advice after an approved answer still checks the new requirement on the unchanged commit", async () => {
  using p = project();
  const answer = "Yes, include the date.";
  const question = "Does the notice have to include the expiry date?";
  const missing = "The notice omits the agreed expiry date.";
  const reviews: Extract<Job, { slot: "specReview" | "standardsReview" }>[] = [];
  const app = open({
    ...p, id: "advice", model: "scripted", check: ["true"],
    async executor(job, _, _model, cwd) {
      switch (job.slot) {
        case "discuss": return { kind: "answer", text: answer };
        case "interview": return { kind: "ticket", text: "Write a cancellation notice.", testing };
        case "implement":
          if (job.correction) return job.clarifications
            ? { kind: "unchanged", text: "The existing wording is clear." }
            : { kind: "question", text: question };
          writeFileSync(join(cwd!, "notice"), "Cancelled.");
          return { kind: "candidate", text: "Done." };
        case "specReview":
          reviews.push(job);
          return { summary: "Notice reviewed.", question: "",
            findings: job.clarifications ? [{ requirementQuote: answer, detail: missing }] : [] };
        case "standardsReview":
          reviews.push(job);
          return { summary: "OK", findings: [], observations: ["Consider clearer wording."] };
      }
    },
  });
  try {
    const say = (text: string) => app.turn({ type: "say", text });
    const approve = (revision: string) => app.turn({ type: "approve", revision, build: true });
    const pause = await approve((await say("Write the cancellation notice.")).revision!);
    expect(pause).toMatchObject({ phase: "decision", decision: { question } });
    const amended = await say(answer);
    expect(reviews).toHaveLength(2);
    const result = await approve(amended.revision!);
    expect(result).toMatchObject({ phase: "blocked", head: pause.head, unresolved: [`Spec · “${answer}” — ${missing}`] });
    expect(reviews.map(r => r.slot)).toEqual(["standardsReview", "specReview", "specReview"]);
    expect(reviews[2]).toMatchObject({ head: pause.head, approved: { revision: amended.revision },
      clarifications: [{ question, answer }], focus: [expect.stringContaining("clarifications")] });
    expect(result.reviews?.at(-1)?.revision).toBe(amended.revision!);
    expect((await app.turn({ type: "resume" })).phase).toBe("blocked");
    expect(reviews).toHaveLength(3);
  } finally { app.close(); }
});

test("independent worker questions come back in one round without launching more work", async () => {
  using p = project();
  const workers: string[] = [];
  const app = open({
    ...p, id: "questions", model: "scripted", check: ["true"],
    async executor(job) {
      switch (job.slot) {
        case "discuss": return { kind: "answer", text: job.conversation.at(-1)!.text };
        case "interview": return { kind: "spec", text: spec.title };
        case "spec": return spec;
        case "slice": return { tickets: [...tickets.map(t => ({ ...t, dependsOn: [] })),
          { id: "C", title: "Send receipt", body: "Confirm by email", dependsOn: [] }] };
        case "implement":
          workers.push(job.ticket.id);
          return { kind: "question", text: job.ticket.id === "A" ? "Keep paid access?" : "Allow undo?" };
      }
    },
  });
  try {
    const tests = await app.turn({ type: "say", text: spec.title });
    const plan = await app.turn({ type: "confirmTesting", id: tests.testingId! });
    const paused = await app.turn({ type: "approve", revision: plan.revision!, build: true });
    expect(paused.phase).toBe("decision");
    expect(paused.message).toContain("Keep paid access?");
    expect(paused.message).toContain("Allow undo?");
    expect(workers.sort()).toEqual(["A", "B"]);
  } finally { app.close(); }
});
