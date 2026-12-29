import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Executor, Job, Ticket } from "../application/ports.ts";
import type { BuildApproval, Output } from "../domain/contracts.ts";
import { gitIntegration } from "../adapters/git.ts";
import { open } from "../compose.ts";
import { implement, project, spec, tickets } from "./subscriptions.ts";

type Review = Extract<Job, { slot: "standardsReview" | "specReview" }>;
type Options = Parameters<typeof open>[0];

const rule = "Export a predicate for undo eligibility.";
const standard = { path: "AGENTS.md", text: "Public API\n" + rule };
const standards = { findings: [], observations: [], summary: "Rules met." };
const advisory = "The two operations use different argument names.";
const advice = { ...standards, observations: [advisory] };
const requirements = { findings: [], question: "", summary: "Reviewed cancellation and undo." };
async function pass({ slot }: Review): Promise<Output<Review["slot"]>> {
  return slot === "standardsReview" ? standards : requirements;
}

function scenario(options: Partial<Options> = {}) {
  const p = project();
  writeFileSync(join(p.repo, standard.path), standard.text);
  p.git("add", standard.path);
  p.git("commit", "-qm", "Document the API standard");
  const workers: { ticket: Ticket; parent: string; cwd: string; approved: BuildApproval }[] = [];
  const reviews: Review[] = [];
  const script = {
    implement,
    outcome: (job: Extract<Job, { slot: "implement" }>): Output<"implement"> => ({ kind: "candidate", text: job.ticket.title }),
    lastPrompt: "",
    review: pass,
  };
  const executor: Executor = async (job, instructions, _model, cwd, _signal, hooks) => {
    script.lastPrompt = instructions;
    hooks.model(job)("completed");
    hooks.turn(10);
    switch (job.slot) {
      case "interview":
        if (job.conversation.length === 1) return { kind: "question", text: "When should access end?" };
        return { kind: "spec", text: "Keep paid access." };
      case "spec": return job.conversation.some(m => m.text.includes("refunds"))
        ? { ...spec, body: spec.body + " Refunds." } : spec;
      // Force the scheduler to use dependencies, not list order.
      case "slice": return { tickets: tickets.toReversed() };
      case "implement":
        if (!cwd || cwd === p.repo) throw new Error("Expected an isolated worktree");
        expect(job).not.toHaveProperty("conversation");
        workers.push({ ticket: job.ticket, parent: job.parent, cwd, approved: job.approved });
        script.implement(cwd, job.ticket.id);
        return script.outcome(job);
      case "standardsReview":
      case "specReview":
        expect(cwd).toBeUndefined();
        expect(job).not.toHaveProperty("conversation");
        reviews.push(job);
        return script.review(job);
    }
  };
  const start = (overrides: Partial<Options>) => open({
    repo: p.repo, dir: p.dir, id: "shop", model: "scripted", check: [process.execPath, "check.js"], executor,
    ...overrides,
  });
  let app = start(options);
  const say = (text: string) => app.turn({ type: "say", text });
  return {
    ...p, base: p.git("rev-parse", "HEAD"), workers, reviews, script, say,
    get app() { return app; },
    reopen(overrides: Partial<Options> = {}) { app.close(); app = start(overrides); },
    async propose() {
      expect(await say("Customers should be able to cancel and undo")).toMatchObject({
        phase: "question", message: expect.stringContaining("When should access end?"),
      });
      const tests = await say("Keep access through the paid period");
      expect(tests).toMatchObject({ phase: "testing", spec });
      const proposal = await app.turn({ type: "confirmTesting", id: tests.testingId! });
      expect(proposal).toMatchObject({ phase: "approval", spec });
      expect(proposal.revision).toBeTruthy();
      return proposal.revision!;
    },
    approve: (revision: string, build = true) => app.turn({ type: "approve", revision, build }),
    resume: () => app.turn({ type: "resume" }),
    [Symbol.dispose]() { app.close(); p[Symbol.dispose](); },
  };
}

test("plan-only approval never dispatches workers or creates an integration branch, even after restart", async () => {
  using f = scenario();
  const revision = await f.propose();
  expect((await f.approve(revision, false)).phase).toBe("planned");
  f.reopen();
  expect((await f.resume()).phase).toBe("planned");
  expect(f.workers).toHaveLength(0);
  expect(f.reviews).toHaveLength(0);
  expect(f.git("branch", "--list")).toBe("* main");
}, 20_000);

test("a revised plan cannot be built with the previous approval", async () => {
  using f = scenario();
  const old = await f.propose();
  const tests = await f.say("Exclude refunds too");
  expect(tests.phase).toBe("testing");
  await expect(f.approve(old)).rejects.toThrow("Stale approval");
  const next = await f.app.turn({ type: "confirmTesting", id: tests.testingId! });
  expect(next).toMatchObject({ phase: "approval", spec: { body: spec.body + " Refunds." } });
  expect(next.revision).not.toBe(old);
  await expect(f.approve(old)).rejects.toThrow("Stale approval");
  expect(f.workers).toHaveLength(0);
  expect(f.git("branch", "--list")).toBe("* main");
}, 20_000);

test("after a crash between Git and SQLite, restarts preserve each commit and both independent reviews", async () => {
  using f = scenario({
    integration(options) {
      const git = gitIntegration(options);
      return {
        ...git,
        async advance(...args) {
          await git.advance(...args);
          throw new Error("power loss");
        },
      };
    },
  });
  const revision = await f.propose();
  expect(f.workers).toHaveLength(0);
  await expect(f.approve(revision)).rejects.toThrow("power loss");
  const a = f.git("rev-parse", f.app.branch);
  expect(f.git("rev-parse", a + "^")).toBe(f.base);
  expect(f.git("show", a + ":subscription.js")).not.toContain("undo");
  f.reopen();
  expect(f.app.state()).toMatchObject({
    integrated: [], intent: { id: "A", parent: f.base, candidate: a },
  });
  const result = await f.resume();
  const b = f.git("rev-parse", f.app.branch);
  expect(result).toMatchObject({ phase: "delivered", head: b });
  f.reopen();
  const verifiedCommits = [{ id: "A", commit: a }, { id: "B", commit: b }];
  const resumed = await f.resume();
  expect(resumed.integrated).toEqual(verifiedCommits);
  expect(resumed.reviews).toEqual([{ head: b, revision, standards, spec: requirements }]);
  expect(f.git("rev-list", "--reverse", "main.." + f.app.branch)).toBe(a + "\n" + b);
  expect(f.workers).toMatchObject([{ ticket: tickets[0], parent: f.base }, { ticket: tickets[1], parent: a }]);
  expect(f.workers[0].cwd).not.toBe(f.workers[1].cwd);
  const change = { base: f.base, head: b, diff: f.git("diff", f.base, b) + "\n", verifiedCommits };
  expect(f.reviews).toEqual([
    { slot: "standardsReview", ...change, standards: [standard] },
    { slot: "specReview", ...change, spec, tickets: tickets.toReversed(), approved: { revision, build: true }, checks: "subscription checks passed" },
  ]);
  expect(f.git("rev-parse", "HEAD")).toBe(f.base);
  expect(f.git("status", "--porcelain")).toBe("");
}, 20_000);

test("cancelling access immediately fails the real check and keeps undo blocked", async () => {
  using f = scenario();
  f.script.implement = cwd => {
    appendFileSync(join(cwd, "subscription.js"), "export const cancel = () => ({ renew: false, paidUntil: 0 });\n");
  };
  const result = await f.approve(await f.propose());
  expect(result.phase).toBe("blocked");
  expect(result.message).toContain("Check failed");
  expect(f.workers.map(w => w.ticket.id)).toEqual(["A"]);
  expect(f.reviews).toHaveLength(0);
  expect(f.git("branch", "--list")).toBe("* main");
}, 20_000);

test("a review cannot sign off on a branch that advanced during review", async () => {
  using f = scenario();
  let other = "";
  f.script.review = async job => {
    if (job.slot === "specReview") {
      other = f.git("commit-tree", job.head + "^{tree}", "-p", job.head, "-m", "Concurrent update");
      f.git("update-ref", "refs/heads/" + f.app.branch, other, job.head);
    }
    return pass(job);
  };
  const result = await f.approve(await f.propose());
  expect(result.phase).toBe("blocked");
  expect(result.reviews).toBeUndefined();
  expect(f.reviews).toHaveLength(2);
  expect(f.git("rev-parse", f.app.branch)).toBe(other);
}, 20_000);

test("both reviews overlap and a failed reviewer waits for its peer before a restart can retry the pair", async () => {
  using f = scenario();
  const failed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.script.review = async job => {
    if (job.slot === "standardsReview") {
      await release.promise;
      return standards;
    }
    failed.resolve();
    throw new Error("Spec reviewer offline");
  };
  const turn = f.approve(await f.propose());
  try {
    await failed.promise;
    await Bun.sleep(0); // Give the failing invocation a chance to settle before releasing its peer.
    expect(f.reviews.map(r => r.slot)).toEqual(["standardsReview", "specReview"]);
    expect(f.app.state().phase).toBe("working");
  } finally { release.resolve(); }
  const result = await turn;
  expect(result.phase).toBe("blocked");
  expect(result.reviews).toBeUndefined();
  expect(result.fix).toBeUndefined();
  f.reopen();
  f.script.review = pass;
  const resumed = await f.resume();
  expect(resumed.phase).toBe("delivered");
  expect(resumed.reviews).toHaveLength(1);
  expect(f.reviews.slice(2)).toEqual(f.reviews.slice(0, 2));
  expect(f.workers).toHaveLength(2);
}, 20_000);

const violation = { standardPath: standard.path, ruleQuote: rule, detail: "Missing exported predicate." };
const missing = { requirementQuote: "Allow undo before expiry.", detail: "Expose canUndo to check eligibility" };
const correction = "Spec · “Allow undo before expiry.” — Expose canUndo to check eligibility";

test("a fresh worker can leave advisory-only code unchanged with a reason, without a commit or another review", async () => {
  const outcomes: unknown[] = [];
  using f = scenario({ onWorker: () => outcome => outcomes.push(outcome) });
  const reason = "The arguments are different domain concepts.";
  f.script.review = async job => job.slot === "standardsReview" ? advice : requirements;
  f.script.outcome = job => job.correction === "advisory"
    ? { kind: "unchanged", text: reason } : { kind: "candidate", text: job.ticket.title };
  const result = await f.approve(await f.propose());
  const head = f.reviews[0].head;
  expect(result).toMatchObject({ phase: "delivered", head, message: expect.stringContaining(reason) });
  expect(result.fix).toBeUndefined();
  expect(f.workers).toHaveLength(3);
  expect(f.workers[2].ticket.body).toContain(advisory);
  expect(outcomes).toContainEqual({ status: "completed", findings: 0, observations: 1 });
  expect(outcomes.at(-1)).toEqual({ status: "completed", unchanged: reason });
  expect(f.git("rev-parse", f.app.branch)).toBe(head);
  expect(f.git("show", head + ":subscription.js")).not.toContain("canUndo");
  f.reopen();
  expect((await f.resume()).reviews).toEqual([{ head, revision: result.revision!, standards: advice, spec: requirements }]);
  expect(f.reviews).toHaveLength(2);
  expect(f.workers).toHaveLength(3);
}, 20_000);

test.each(["Send an email receipt.", spec.testing[0].misses])("an unsupported spec finding cannot start a correction or count as a review (%s)", async requirementQuote => {
  using f = scenario();
  f.script.review = async job => job.slot === "standardsReview" ? standards :
    { ...requirements, findings: [{ requirementQuote, detail: "Missing receipt." }] };
  const result = await f.approve(await f.propose());
  expect(result).toMatchObject({ phase: "blocked", message: expect.stringContaining("verbatim") });
  expect(result.reviews).toBeUndefined();
  expect(result.fix).toBeUndefined();
  expect(f.workers).toHaveLength(2);
}, 20_000);

test("declining required findings cannot deliver their reviewed commit", async () => {
  using f = scenario();
  f.script.review = async job => job.slot === "standardsReview" ? advice : { ...requirements, findings: [missing] };
  f.script.outcome = job => job.correction === "required"
    ? { kind: "unchanged", text: "Skip all fixes." } : { kind: "candidate", text: job.ticket.title };
  const result = await f.approve(await f.propose());
  expect(result).toMatchObject({ phase: "blocked", message: expect.stringContaining("Only advisory") });
  expect(result.fix?.body).toContain(correction);
  expect(result.reviews?.at(-1)?.spec.findings).toEqual([missing]);
  expect(f.git("rev-parse", f.app.branch)).toBe(f.reviews[0].head);
}, 20_000);

test("declining advice cannot credit an intervening commit with the earlier review", async () => {
  using f = scenario();
  f.script.review = async job => job.slot === "standardsReview" ? advice : requirements;
  f.script.outcome = job => {
    if (!job.correction) return { kind: "candidate", text: job.ticket.title };
    const other = f.git("commit-tree", job.parent + "^{tree}", "-p", job.parent, "-m", "Concurrent update");
    f.git("update-ref", "refs/heads/" + f.app.branch, other, job.parent);
    return { kind: "unchanged", text: "Keep the original names." };
  };
  const result = await f.approve(await f.propose());
  expect(result).toMatchObject({ phase: "blocked", message: expect.stringContaining("Reviewed commit changed") });
  expect(result.reviews?.at(-1)?.head).not.toBe(f.git("rev-parse", f.app.branch));
}, 20_000);

for (const [axis, rules, gaps] of [
  ["advisory only", [], []], ["standards", [violation], []], ["spec", [], [missing]], ["both", [violation], [missing]],
] as const) {
  test(`a correction for ${axis} includes advice and verifies just the affected findings`, async () => {
    using f = scenario();
    const first = {
      standards: { ...advice, findings: [...rules] },
      spec: { ...requirements, findings: [...gaps] },
    };
    f.script.review = async job => {
      if (f.workers.length === 3) return job.slot === "standardsReview" ? advice : requirements;
      return job.slot === "standardsReview" ? first.standards : first.spec;
    };
    const revision = await f.propose();
    const result = await f.approve(revision);
    const head = f.git("rev-parse", f.app.branch);
    expect(result).toMatchObject({ phase: "delivered", head });
    expect(f.workers).toHaveLength(3);
    expect(new Set(f.workers.map(w => w.cwd)).size).toBe(3);
    const parent = f.reviews[0].head;
    expect(f.workers[2].parent).toBe(parent);
    expect(f.workers[2].approved).toEqual({ revision, build: true });
    for (const review of f.reviews) {
      if (review.slot === "specReview") expect(review.approved).toEqual({ revision, build: true });
    }
    expect(f.workers[2].ticket.body).toBe([
      ...rules.map(item => `Standards · AGENTS.md · ${rule} — ${item.detail}`),
      ...gaps.map(() => correction),
      "Standards · advisory · " + advisory,
    ].join("\n\n"));
    expect(f.git("rev-parse", f.app.branch + "^")).toBe(parent);
    expect(f.reviews.map(r => [r.slot, r.head])).toEqual([
      ["standardsReview", parent], ["specReview", parent],
      ["standardsReview", head], ...(gaps.length ? [["specReview", head]] : []),
    ]);
    expect(f.reviews[2].focus).toEqual([
      ...rules.map(item => `Standards · AGENTS.md · ${rule} — ${item.detail}`),
      "Standards · advisory · " + advisory,
    ]);
    if (gaps.length) expect(f.reviews[3].focus).toEqual([correction]);
    for (const review of f.reviews.slice(2)) expect(review.diff).toContain("export const canUndo");
    f.reopen();
    expect(f.app.state().reviews).toEqual([
      { head: parent, revision, ...first },
      { head, revision, standards: advice, spec: requirements, focus: { standards: head, spec: gaps.length ? head : parent } },
    ]);
  }, 20_000);
}

test("an open plan stays pinned when a new release becomes available", async () => {
  using f = scenario({ version: "1.0.0" });
  const revision = await f.propose();
  const pinned = f.app.composition;
  f.reopen({ version: "1.1.0" });
  expect(f.app.composition).toBe(pinned);
  expect((await f.approve(revision)).phase).toBe("delivered");
  expect(f.script.lastPrompt).toContain("Wayfinder 1.0.0");
  f.reopen({ version: "1.1.0", id: "other" });
  expect(f.app.composition).not.toBe(pinned);
  await f.say("Customers should be able to cancel and undo");
  expect(f.script.lastPrompt).toContain("Wayfinder 1.1.0");
}, 20_000);

test("unresolved findings survive resume without a new verdict on unchanged code", async () => {
  using f = scenario();
  f.script.review = async job => job.slot === "specReview" ? { ...requirements, findings: [missing] } : standards;
  expect((await f.approve(await f.propose())).phase).toBe("blocked");
  f.reopen();
  f.script.review = pass;
  expect(await f.resume()).toMatchObject({ phase: "blocked", unresolved: [correction] });
  expect(f.reviews).toHaveLength(3);
  expect(f.reviews.at(-1)).toMatchObject({ slot: "specReview", focus: [correction] });
  expect(f.workers).toHaveLength(3);
}, 20_000);

test("state cannot be written into the project, even through a symlink", () => {
  using p = project();
  const dir = join(p.dir, "alias");
  mkdirSync(p.dir);
  symlinkSync(p.repo, dir);
  expect(() => open({ repo: p.repo, dir, id: "private", model: "scripted", check: ["true"] })).toThrow("outside");
  expect(p.git("status", "--porcelain")).toBe("");
});

test("cancelling while the approval base is being checked grants no build authority", async () => {
  const abort = new AbortController();
  let cancel = false;
  using f = scenario({
    integration(options) {
      const git = gitIntegration(options);
      return {
        ...git,
        async base() {
          const base = await git.base();
          if (cancel) abort.abort();
          return base;
        },
      };
    },
  });
  const revision = await f.propose();
  cancel = true;
  await expect(f.app.turn({ type: "approve", revision, build: true }, abort.signal)).rejects.toThrow();
  f.reopen();
  expect((await f.resume()).phase).toBe("approval");
  expect(f.workers).toHaveLength(0);
}, 20_000);

test("the starting commit and check command are part of the approval", async () => {
  using f = scenario();
  const revision = await f.propose();
  f.git("commit", "--allow-empty", "-qm", "Project changed while deciding");
  await expect(f.approve(revision)).rejects.toThrow("project changed");
  expect(() => f.reopen({ check: ["different"] })).toThrow("same project check");
  expect(f.workers).toHaveLength(0);
}, 20_000);
