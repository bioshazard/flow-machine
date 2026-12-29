import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { digest } from "../../lib/runshape/core/index.ts";
import { backend } from "../adapters/acp.ts";
import { checkpoint, readIdleCheckpoint } from "../adapters/sqlite.ts";
import { forkPlan } from "../application/fork-plan.ts";
import type { State } from "../application/ports.ts";
import { saveCheckpoint } from "../application/tickets.ts";
import { open, projectState } from "../compose.ts";
import { assignment } from "../domain/delivery.ts";
import { release } from "../release.ts";
import { implement, project, testing } from "./subscriptions.ts";

const agreement = "Keep access through expiry.";
const ports = { revision: digest, check: ["test"] };
function blocked(route: "small" | "ticket" = "small", base = "base"): State {
  return {
    phase: "blocked", route, base, agreement, ...assignment(route, agreement, structuredClone(testing)),
    integrated: [], revision: "old", approved: { revision: "old", build: true },
    notes: [{ kind: "term", context: "", title: "Expiry", body: "Last paid day." }],
    sourceFindings: [{ kind: "found", text: "Access expires at midnight.", unresolved: [] }],
    conversation: [
      { role: "user", text: "Cancel renewal." }, { role: "assistant", text: "When does access end?" },
      { role: "user", text: "At expiry." }, { role: "assistant", text: "Old proposal" },
      { role: "assistant", text: "First failure" }, { role: "assistant", text: "Retry failure" },
    ],
    message: "Retry failure",
  };
}

test("a new proposal keeps the public interview and agreed tests without the earlier delivery attempts", () => {
  for (const route of ["small", "ticket"] as const) {
    const source = blocked(route);
    const copy = forkPlan(source, "base", ports);
    expect(copy).toEqual({
      phase: "approval", route, agreement, base: "base", spec: source.spec, tickets: source.tickets,
      notes: source.notes, sourceFindings: source.sourceFindings, integrated: [],
      conversation: [...source.conversation.slice(0, 3), { role: "assistant", text: copy.message }],
      message: expect.stringContaining(testing[0].catches),
      revision: digest([route, "base", source.spec, source.tickets, source.notes, ports.check,
        source.conversation.filter(m => m.role === "user"), [], null, agreement, [], null]),
    });
    const prepared = forkPlan(source, "base", { ...ports, prepare: ["install"] });
    expect(prepared.revision).not.toBe(copy.revision);
    expect(forkPlan(source, "base", { ...ports, quickCheck: ["quick"] }).revision).not.toBe(copy.revision);
    expect(forkPlan(source, "base", { ...ports, prepare: ["install", "--frozen"] }).revision).not.toBe(prepared.revision);
    copy.spec!.testing[0].seam = "Changed";
    copy.notes![0].body = "Changed";
    copy.conversation[0].text = "Changed";
    expect(source).toEqual(blocked(route));
  }
});

test("a fork rejects changed scope, borrowed work, stale bases and unfinished delivery", () => {
  const s = blocked();
  const candidate = { id: "small", parent: "base", candidate: "candidate" };
  const ticket = s.tickets![0];
  const invalid: Partial<State>[] = [
    { phase: "working" }, { route: "spec" }, { approved: undefined }, { revision: "changed" },
    { approved: { revision: "old", build: false } }, { source: { reference: "borrowed", revision: "old" } },
    { agreement: "Something else" }, { tickets: [{ ...ticket, body: "changed" }] },
    { tickets: [ticket, ticket] }, { tickets: [{ ...ticket, dependsOn: ["another"] }] },
    { spec: { ...s.spec!, testing: [] } }, { decision: { question: "Which plan?" } },
    { evidence: [{ kind: "ui", brief: "Try it", artifact: "private", commit: "demo", report: "Report", verdict: "A" }] },
    { head: "head" }, { documentation: "docs" }, { prepared: [candidate] }, { intent: candidate },
    { integrated: [{ id: "small", commit: "landed" }] },
  ];
  for (const patch of invalid) expect(() => forkPlan({ ...s, ...patch }, "base", ports)).toThrow();
  expect(() => forkPlan(s, "other", ports)).toThrow("project changed");
});

function saveSource(p: ReturnType<typeof project>, source: State, id = "original") {
  const { dir } = projectState(p.repo, p.dir);
  const previous = release("old", () => []);
  previous.graph.artifact = digest("old executable");
  const old = checkpoint(dir, id, previous, "workflow", { large: "l", medium: "m", small: "s" }, ["old"])!;
  try { saveCheckpoint(old, source, undefined, "private interview history"); }
  finally { old.close(); }
  return dir;
}

test("a fresh effort can inspect and save the copied proposal only under its new revision", async () => {
  using p = project();
  const source = blocked("small", p.base);
  const dir = saveSource(p, source);
  const options = {
    repo: p.repo, dir: p.dir, id: "copy", prepare: ["install"], check: ["test"],
    async executor() { throw new Error("Unexpected model call."); },
  };
  const target = open(options);
  try {
    const copy = await target.forkPlan!("original");
    expect(copy.phase).toBe("approval");
    expect(copy.approved).toBeUndefined();
    expect(target.tickets.list()).toEqual([]);
    await expect(target.forkPlan!("original")).rejects.toThrow("new effort");
  } finally { await target.close(); }
  const resumed = open({ ...options, resume: true });
  try {
    const copy = resumed.state();
    expect(await resumed.turn({ type: "resume" })).toEqual(copy);
    await expect(resumed.turn({ type: "approve", revision: source.revision!, build: false })).rejects.toThrow("Stale approval");
    const saved = await resumed.turn({ type: "approve", revision: copy.revision!, build: false });
    expect(saved.phase).toBe("planned");
    expect(resumed.tickets.read("delivery", "small")?.status).toBe("open");
    expect(p.git("branch", "--list", resumed.branch)).toBe("");
    expect(readIdleCheckpoint(dir, "original")).toEqual(source);
  } finally { await resumed.close(); }
});

test("discussing a recovered change can reoffer verification without revising or approving it", async () => {
  using p = project();
  const head = p.git("commit-tree", "HEAD^{tree}", "-p", p.base, "-m", "Cancel renewal");
  saveSource(p, { ...blocked("small", p.base), notes: [], head, integrated: [{ id: "small", commit: head }] });
  const target = open({
    ...p, id: "copy", model: "scripted", check: ["true"],
    async executor(job) {
      if (job.slot !== "discuss") throw new Error("Unexpected job " + job.slot);
      expect(job.situation).toBe("progress");
      expect(JSON.parse(job.context)).toMatchObject({ head, next: expect.stringContaining("verification") });
      return job.conversation.length === 1
        ? { kind: "explain", text: "The change is ready for verification." }
        : { kind: "present", text: "Review the change." };
    },
  });
  try {
    const copied = await target.forkPlan!("original");
    const { discussion, ...unchanged } = await target.turn({ type: "say", text: "What is left?" });
    expect(discussion?.[1].text).toContain("ready for verification");
    expect(unchanged).toEqual(copied);
    expect(await target.turn({ type: "say", text: "Yes, continue." })).toEqual(copied);
    expect(copied.approved).toBeUndefined();
    expect(p.git("branch", "--list", target.branch)).toBe("");
  } finally { await target.close(); }
});

test("confirming an interrupted check verifies the exact change above its documents without rebuilding", async () => {
  using p = project();
  p.git("switch", "-qc", "source");
  writeFileSync(join(p.repo, "CONTEXT.md"), "Expiry is the last paid day.\n");
  p.git("add", "CONTEXT.md");
  p.git("commit", "-qm", "Define expiry");
  const documentation = p.git("rev-parse", "HEAD");
  implement(p.repo, "A");
  p.git("commit", "-qam", "Cancel renewal");
  const head = p.git("rev-parse", "HEAD");
  p.git("switch", "-q", "main");
  const interrupted = (commit: string): State => ({
    ...blocked("small", p.base), phase: "working", documentation, head: commit,
    integrated: [{ id: "small", commit }], repair: { head: commit, diagnostic: "Check interrupted." },
    fix: { id: "check-" + commit, title: "Repair the failing check", body: "Debug the change.", dependsOn: [] },
  });
  const source = interrupted(head);
  const dir = saveSource(p, source);
  const wrong = interrupted(p.git("commit-tree", head + "^{tree}", "-p", p.base, "-m", "Skipped docs"));
  saveSource(p, wrong, "wrong");
  expect(forkPlan(wrong, p.base, ports).revision).not.toBe(forkPlan(source, p.base, ports).revision);

  const calls: string[] = [];
  const target = open({
    ...p, id: "copy", model: "scripted", check: [process.execPath, "check.js"],
    async executor(job) {
      calls.push(job.slot);
      if (job.slot === "specReview") return { summary: "Paid access preserved.", findings: [], question: "" };
      if (job.slot === "standardsReview") return { summary: "Checked.", findings: [], observations: [] };
      throw new Error("Unexpected job " + job.slot);
    },
  });
  const signal = new AbortController().signal;
  const app = await backend([{ id: "scripted", name: "Test", images: false }], () => target)
    .open({ cwd: p.repo, id: "copy", resume: false, signal, emit() {} });
  try {
    await expect(target.forkPlan!("wrong")).rejects.toThrow("direct child");
    await app.prompt({ input: "/fork-plan original", images: [], signal, write() {},
      async choose(message, choices) {
        expect(message).toContain(head.slice(0, 10));
        expect(p.git("branch", "--list", target.branch)).toBe("");
        expect(calls).toEqual([]);
        return choices.find(choice => choice.label === "Continue verification")?.value;
      } });
    expect(target.state()).toMatchObject({ phase: "delivered", head, documentation, checks: expect.stringContaining("subscription checks passed") });
    expect(calls.sort()).toEqual(["specReview", "standardsReview"]);
    expect(p.git("rev-parse", target.branch)).toBe(head);
    expect(p.git("rev-parse", "source")).toBe(head);
    expect(p.git("rev-parse", "HEAD")).toBe(p.base);
    expect(readIdleCheckpoint(dir, "original")).toEqual(source);
  } finally { await app.close(); }
});
