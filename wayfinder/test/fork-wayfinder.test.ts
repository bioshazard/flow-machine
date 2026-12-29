import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { snapshotArtifact } from "../../lib/artifacts.ts";
import { digest } from "../../lib/runshape/core/index.ts";
import { backend } from "../adapters/acp.ts";
import { localObjects } from "../adapters/objects.ts";
import { checkpoint, readIdleCheckpoint } from "../adapters/sqlite.ts";
import { notesFor } from "../application/documents.ts";
import { forkPlan } from "../application/fork-plan.ts";
import { mapAgreement } from "../application/mapping.ts";
import type { Executor, State } from "../application/ports.ts";
import { saveCheckpoint } from "../application/tickets.ts";
import { open, projectState } from "../compose.ts";
import { release } from "../release.ts";
import { implement, project, spec, tickets } from "./subscriptions.ts";

const ports = { revision: digest, check: ["test"] };

function blocked(): State {
  const map: NonNullable<State["map"]> = {
    destination: "Allow cancellation.", notes: "", revision: 3, serial: 3, conversation: [], fog: [],
    questions: [
      { id: "terms", kind: "research", title: "Terms", question: "When does access end?", blockedBy: [] },
      { id: "undo", kind: "grilling", title: "Undo", question: "Can we undo?", blockedBy: ["terms"] },
    ],
    decisions: [
      { id: "terms", title: "Terms", kind: "answer", text: "At expiry.", citations: ["terms.md"], researchRef: "ref" },
      { id: "undo", title: "Undo", kind: "answer", text: "Until expiry.", citations: [],
        notes: [{ kind: "term", context: "", title: "Expiry", body: "End of the paid period." }] },
    ],
  };
  return {
    phase: "blocked", route: "wayfinder", base: "base", map, agreement: mapAgreement(map),
    spec: structuredClone(spec), tickets: structuredClone(tickets),
    revision: "old", approved: { revision: "old", build: true }, integrated: [],
    notes: [{ kind: "term", context: "", title: "Expiry", body: "Earlier wording." }],
    sourceFindings: [{ kind: "found", text: "Plans renew monthly.", unresolved: [] }],
    conversation: [
      { role: "user", text: "Cancel and undo." }, { role: "assistant", text: "Old proposal" },
      { role: "assistant", text: "First failure" },
    ],
    message: "First failure", diagnostics: "Raw output",
  };
}

test("a blocked Wayfinder build returns to proposal review with its decisions and no delivery state", () => {
  const source = blocked();
  const copy = forkPlan(source, "base", ports);
  expect(copy).toEqual({
    phase: "approval", route: "wayfinder", base: "base", integrated: [], revision: expect.any(String),
    map: source.map, agreement: source.agreement, spec, tickets, notes: source.notes, sourceFindings: source.sourceFindings,
    message: expect.stringContaining(tickets[1].title),
    conversation: [source.conversation[0], { role: "assistant", text: copy.message }],
  });
  expect(copy.revision).not.toBe(source.revision);
  expect(forkPlan(source, "base", { ...ports, prepare: ["install"] }).revision).not.toBe(copy.revision);
  // Previously written documents are proposed again, including no-op writes.
  for (const state of [{ documentation: "base" }, { head: "docs", documentation: "docs" }]) {
    expect(forkPlan({ ...source, ...state }, "base", ports)).toEqual(copy);
  }
  expect(notesFor(copy)[0].body).toBe("End of the paid period.");
  copy.map!.decisions.pop();
  expect(notesFor(copy)[0].body).toBe("Earlier wording.");
  copy.spec!.testing.pop();
  copy.tickets![1].dependsOn.pop();
  expect(source).toEqual(blocked());
});

test("Wayfinder recovery rejects outstanding work, ambiguous heads and stale approval", () => {
  const source = blocked();
  const candidate = { id: "A", parent: "base", candidate: "edit" };
  const invalid: Partial<State>[] = [
    { phase: "working" }, { approved: undefined }, { revision: "different" },
    { approved: { revision: "old", build: false } }, { source: { reference: "other", revision: "old" } },
    { prototype: { kind: "logic", brief: "Try undo." } },
    { evidence: [{ kind: "ui", brief: "Try", artifact: "a", commit: "demo", report: "UI", verdict: "B" }] },
    { prepared: [candidate] }, { intent: candidate }, { intent: { ...candidate, id: undefined, documentation: true } },
    { integrated: [{ id: "A", commit: "done" }] }, { decision: { question: "What next?" } },
    { fix: tickets[0] }, { repair: { head: "edit", diagnostic: "Failed." } }, { checks: "" },
    { recoveredHead: "edit" }, { head: "edit" }, { documentation: "docs" }, { documentation: "docs", head: "edit" },
    { documentation: "base", head: "base" },
    { documentation: "docs", head: "docs", notes: [], map: {
      ...source.map!, decisions: source.map!.decisions.map(({ notes, ...decision }) => decision),
    } },
  ];
  for (const patch of invalid) expect(() => forkPlan({ ...source, ...patch }, "base", ports)).toThrow();
  expect(() => forkPlan(source, "other", ports)).toThrow("project changed");
});

test("Wayfinder recovery revalidates the settlement, test plan and ticket graph", () => {
  const source = blocked();
  const map = source.map!;
  const invalid: Partial<State>[] = [
    { map: undefined }, { agreement: "Changed." }, { map: { ...map, active: "undo" } },
    { map: { ...map, fog: ["Unknown"] } }, { map: { ...map, decisions: map.decisions.slice(0, 1) } },
    { map: { ...map, decisions: map.decisions.map(d => ({ ...d, researchRef: undefined })) } },
    { spec: { ...spec, testing: [] } }, { spec: { ...spec, body: "" } }, { tickets: [] },
    { tickets: [tickets[1]] }, { tickets: [tickets[0], tickets[0]] },
    { tickets: [{ ...tickets[0], dependsOn: ["B"] }, tickets[1]] },
    { tickets: [tickets[0], { ...tickets[1], verification: "deferred" }] },
  ];
  for (const patch of invalid) expect(() => forkPlan({ ...source, ...patch }, "base", ports)).toThrow();
});

test("upgrade stages an intact plan across releases, then waits for a new approval", async () => {
  using p = project();
  const { dir } = projectState(p.repo, p.dir);
  const prior = release("old", () => []);
  prior.graph.artifact = digest("old executable");
  const old = checkpoint(dir, "original", prior, "workflow", { large: "l", medium: "m", small: "s" }, ["old"])!;
  const original = "wayfinder/" + old.pin.process;
  const head = p.git("commit-tree", "HEAD^{tree}", "-p", p.base, "-m", "Terms");
  const objects = localObjects(join(dir, "objects"));
  const note = "Paid access ends at expiry.";
  const source = { ...blocked(), base: p.base, head, documentation: head };
  source.map!.decisions[0].researchRef = localObjects(join(p.dir, "backup")).put(note);
  saveCheckpoint(old, source, undefined, "private history");
  const calls: string[] = [];
  writeFileSync(join(p.dir, "backup", "icon.png"), Buffer.from([0, 1, 2]));
  const grant = { id: "upstream", ticket: "A", ...snapshotArtifact(join(p.dir, "backup")) };
  const options = { repo: p.repo, dir: p.dir, id: "new", check: ["true"], artifacts: [grant],
    tuning: { budget: "generous" as const },
    executor: (async (job, _, _model, cwd, signal) => {
      calls.push(job.slot);
      if (job.slot === "implement") {
        if (job.ticket.id === grant.ticket) await grant.copy(cwd!, "vendor/icons", signal);
        implement(cwd!, job.ticket.id);
        return { kind: "candidate", text: "Done" };
      }
      if (job.slot === "specReview" || job.slot === "standardsReview") {
        expect(job.diff).toContain(grant.digest);
        expect(job.diff).toContain("vendor/icons");
        expect(job.diff).toContain("subscription.js");
        expect(job.diff).not.toContain("icon.png");
      }
      if (job.slot === "specReview") return { summary: "Checked.", findings: [], question: "" };
      if (job.slot === "standardsReview") return { summary: "Checked.", findings: [], observations: [] };
      throw new Error("Unexpected planning turn");
    }) satisfies Executor };
  const target = open(options);
  const signal = new AbortController().signal;
  const app = await backend([{ id: "workflow", name: "Test", images: false }], () => target)
    .open({ cwd: p.repo, id: "new", resume: false, signal, emit() {} });
  try {
    await expect(target.upgrade!("original")).rejects.toThrow("branch changed");
    p.git("branch", original, head);
    await expect(target.upgrade!("original")).rejects.toThrow("research note");
    objects.put(note);
    const ticket = old.tickets.read("delivery", "A")!;
    old.tickets.update({ ...ticket, title: "Rewritten" });
    await expect(target.upgrade!("original")).rejects.toThrow("tracker");
    old.tickets.update(ticket);
    expect(target.state().phase).toBe("new");
    expect(target.tickets.list()).toEqual([]);
    let output = "";
    await app.prompt({ input: "/upgrade original", images: [], signal, write(text) { output += text; },
      async choose() { throw new Error("Upgrade cannot start a build."); } });
    expect(output).toContain("2 decisions and 2 tickets");
    expect(output).toContain("project documents on a new branch");
    for (const input of ["", "/access", "/status"]) {
      if (input) {
        output = "";
        await app.prompt({ input, images: [], signal, write(text) { output += text; } });
      }
      expect(output).toContain("Ticket `A` can read and copy `upstream`");
      expect(output).toContain(grant.digest.slice(7, 19));
      expect(output).toContain("Generous budget");
      expect(output).toContain("tokens excluding cache reads, 400 tool calls, 60 minutes");
      expect(output).not.toContain(p.dir);
    }
    output = "";
    await app.prompt({ input: "/upgrade", images: [], signal, write(text) { output += text; } });
    expect(output).toContain("/upgrade new");
    expect(target.state().approved).toBeUndefined();
    expect(target.tickets.readSpec()).toEqual(spec);
    expect(target.tickets.list().map(t => t.kind)).toEqual(["decision", "decision"]);
    expect(await target.readResearch!("terms")).toBe(note);
    expect(p.git("branch", "--list", target.branch)).toBe("");
    expect(calls).toEqual([]);
  } finally { old.close(); await app.close(); }
  const resumed = open({ ...options, tuning: { budget: "standard" }, resume: true });
  try {
    expect(resumed.budget?.name).toBe("generous");
    const proposal = resumed.state();
    expect(proposal).toMatchObject({ phase: "approval", map: source.map, spec, tickets });
    await expect(resumed.turn({ type: "approve", revision: "old", build: true })).rejects.toThrow("Stale approval");
    expect(calls).toEqual([]);
    const done = await resumed.turn({ type: "approve", revision: proposal.revision!, build: true });
    expect(done.phase).toBe("delivered");
    expect(done.integrated.map(i => i.id)).toEqual(["A", "B"]);
    expect(calls.sort()).toEqual(["implement", "implement", "specReview", "standardsReview"]);
    expect(p.git("rev-parse", original)).toBe(head);
    expect(readIdleCheckpoint(dir, "original")).toEqual(source);
  } finally { await resumed.close(); }
}, 30_000);

test("a partial upgrade waits for consent, then starts only the remaining ticket at the combined commit", async () => {
  using p = project();
  const { dir } = projectState(p.repo, p.dir);
  const old = checkpoint(dir, "original", release("old", () => []), "workflow", { large: "l", medium: "m", small: "s" }, ["old"])!;
  const original = "wayfinder/" + old.pin.process;
  p.git("switch", "-qc", original);
  writeFileSync(join(p.repo, "CONTEXT.md"), "Expiry means the end of the paid period.");
  p.git("add", "CONTEXT.md");
  p.git("commit", "-qm", "Terms");
  const documentation = p.git("rev-parse", "HEAD");
  const commit = (id: string) => {
    implement(p.repo, id);
    p.git("commit", "-qam", id);
    return p.git("rev-parse", "HEAD");
  };
  p.git("switch", "-qc", "parallel");
  const worker = commit("C");
  p.git("switch", "-q", original);
  const first = commit("A");
  const head = commit("C");
  p.git("switch", "-q", "main");
  const source: State = { ...blocked(), base: p.base, documentation, head,
    tickets: [...tickets, { id: "C", title: "Show undo", body: "Expose when undo is available.", dependsOn: [] }],
    integrated: [{ id: "A", commit: first }, { id: "C", commit: head, worker: { base: documentation, commit: worker } }],
    clarifications: [{ question: "Which time zone?", answer: "UTC." }] };
  source.map!.decisions[0].researchRef = localObjects(join(dir, "objects")).put("Paid access ends at expiry.");
  saveCheckpoint(old, source, undefined, "private history");
  old.close();
  const calls: string[] = [];
  const options = { repo: p.repo, dir: p.dir, id: "new", check: ["bun", "check.js"],
    executor: (async (job, _, _model, cwd) => {
      calls.push(job.slot);
      if (job.slot === "implement") {
        expect(job).toMatchObject({ ticket: { id: "B" }, parent: head, clarifications: source.clarifications });
        implement(cwd!, job.ticket.id);
        return { kind: "candidate", text: "Done" };
      }
      if (job.slot === "specReview") return { summary: "Checked.", findings: [], question: "" };
      if (job.slot === "standardsReview") return { summary: "Checked.", findings: [], observations: [] };
      throw new Error("Unexpected planning turn");
    }) satisfies Executor };
  const target = open(options);
  const signal = new AbortController().signal;
  const app = await backend([{ id: "workflow", name: "Test", images: false }], () => target)
    .open({ cwd: p.repo, id: "new", resume: false, signal, emit() {} });
  try {
    const prompt = async (input: string) => {
      let output = "";
      await app.prompt({ input, images: [], signal, write(text) { output += text; },
        async choose(form, choices) {
          expect(input).toBe("/implement");
          expect(form).toContain("UTC.");
          expect(choices.map(c => c.label)).toEqual(["Keep paused", "Continue remaining tickets"]);
          return "keep";
        } });
      return output;
    };
    expect(await prompt("/upgrade original")).toContain("2 of 3 tickets integrated");
    expect(await prompt("/status")).toContain("remaining 1 ticket");
    expect(await prompt("/proposal")).toContain("Schedule cancellation · Integrated");
    expect(await prompt("/implement")).toContain("Build paused");
    expect(target.state().approved).toBeUndefined();
    expect(p.git("branch", "--list", target.branch)).toBe("");
    expect(calls).toEqual([]);
  } finally { await app.close(); }
  const resumed = open({ ...options, resume: true });
  try {
    await expect(resumed.turn({ type: "approve", revision: "old", build: true })).rejects.toThrow("Stale approval");
    const done = await resumed.turn({ type: "approve", revision: resumed.state().revision!, build: true });
    expect(done.phase).toBe("delivered");
    expect(done.integrated.map(i => i.id)).toEqual(["A", "C", "B"]);
    expect(calls.sort()).toEqual(["implement", "specReview", "standardsReview"]);
    expect(p.git("rev-parse", resumed.branch + "^")).toBe(head);
    expect(p.git("rev-parse", original)).toBe(head);
    expect(readIdleCheckpoint(dir, "original")).toEqual(source);
  } finally { await resumed.close(); }
}, 30_000);
