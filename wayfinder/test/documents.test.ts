import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { backend } from "../adapters/acp.ts";
import { gitIntegration } from "../adapters/git.ts";
import { withdrawNotes } from "../application/documents.ts";
import type { Executor, State } from "../application/ports.ts";
import { open } from "../compose.ts";
import { implement, project, spec, testing, tickets } from "./subscriptions.ts";
import { commandName } from "./command-name.ts";

const term = { kind: "term" as const, context: "", title: "Cancellation", body: "Stopping renewal while keeping paid access." };
const adr = { kind: "adr" as const, context: "", title: "Keep billing history",
  body: "Keep the billing ledger for disputes. This costs more storage than deleting it on cancellation." };

test("a saved plan keeps the prose private until approval and recovers its documents after Git advances", async () => {
  using p = project();
  let workers = 0;
  const executor: Executor = async (job, _, _model, cwd) => {
    switch (job.slot) {
      case "interview":
        if (!job.approvedNotes) return { kind: "question", text: "Record why we keep the billing ledger?", notes: [term] };
        expect(job.approvedNotes).toEqual([term]);
        return { kind: "spec", text: "Stop renewal. Keep billing history.", notes: [adr] };
      case "spec":
        expect(job.approvedNotes).toEqual([term, adr]);
        return spec;
      case "slice":
        expect(job.approvedNotes).toEqual([term, adr]);
        return { tickets: [tickets[0]] };
      case "implement":
        workers++;
        expect(job.approvedNotes).toEqual([term, adr]);
        expect(readFileSync(join(cwd!, "GLOSSARY.md"), "utf8")).toContain(term.body);
        implement(cwd!, "A");
        return { kind: "candidate", text: "Keep access." };
      case "specReview":
        expect(job.approvedNotes).toEqual([term, adr]);
        return { summary: "Matches.", question: "", findings: [] };
      case "standardsReview":
        return { summary: "OK.", observations: [], findings: [] };
      default: throw new Error("Unexpected " + job.slot);
    }
  };
  const options = { repo: p.repo, dir: p.dir, id: "billing", check: ["true"], executor };
  let app = open({ ...options, integration(options) {
    const git = gitIntegration(options);
    return { ...git, async advance(...args) { await git.advance(...args); throw new Error("power loss"); } };
  } });
  try {
    const start = await app.turn({ type: "say", text: "Cancellation stops renewal. Keep the ledger." });
    expect(start.notes).toEqual([term]);
    const tests = await app.turn({ type: "say", text: "Yes, record it." });
    const plan = await app.turn({ type: "confirmTesting", id: tests.testingId! });
    expect(app.tickets.list()).toEqual([]);
    const revision = plan.revision!;
    await app.turn({ type: "approve", revision, build: false });
    expect(app.tickets.read("delivery", "A")?.status).toBe("open");
    expect(p.git("branch", "--list")).toBe("* main");
    await expect(app.turn({ type: "approve", revision, build: true })).rejects.toThrow("power loss");
    expect(workers).toBe(0);
    const head = p.git("rev-parse", app.branch);
    app.close();
    app = open({ ...options, resume: true });
    const result = await app.turn({ type: "resume" });
    expect(result).toMatchObject({ phase: "delivered", documentation: head });
    expect(result.integrated.map(t => t.id)).toEqual(["A"]);
    expect(p.git("rev-parse", app.branch + "^")).toBe(head);
    expect(p.git("show", app.branch + ":docs/adr/0001-keep-billing-history.md")).toContain(adr.body);
    expect(p.git("status", "--porcelain")).toBe("");
    expect(p.git("rev-parse", "HEAD")).toBe(p.base);
    expect(workers).toBe(1);
  } finally { app.close(); }
}, 20000);

test("ACP shows the exact notes before approval and reads saved tickets without another model turn", async () => {
  using p = project();
  let calls = 0;
  const provider = backend([{ id: "workflow", name: "Workflow", images: false }], options =>
    open({ ...options, dir: p.dir, check: ["true"], executor: async () => {
      calls++;
      return { kind: "small", text: "Stop automatic renewal.", testing, notes: [term] };
    } }));
  const signal = new AbortController().signal;
  const app = await provider.open({ id: "billing", cwd: p.repo, resume: false, signal, emit() {} });
  async function say(input: string) {
    let result = "";
    await app.prompt({ input, images: [], signal, write(chunk) { result += chunk; },
      async choose(text) { expect(text).toContain(term.body); return "plan"; } });
    return result;
  }
  try {
    const saved = await say("Stop automatic renewal.");
    expect(saved).toContain("Plan saved");
    expect(saved).not.toContain(term.body);
    expect(await say("/status")).toContain(term.body);
    expect(await say("/docs")).toContain(term.body);
    const listing = await say("/tickets");
    const command = listing.match(/\x60(\/tickets delivery [^\x60]+)\x60/)![1];
    expect(await say(command)).toContain("Stop automatic renewal.");
    expect(calls).toBe(1);
  } finally { await app.close(); }
});

for (const ignored of [true, false]) {
  test(ignored ? "an ignored ADR blocks the entire batch" : "an unchanged glossary needs no extra commit", async () => {
    using p = project();
    writeFileSync(join(p.repo, "GLOSSARY.md"), "# Glossary\n\n## Language\n\n**Cancellation**:\n" + term.body + "\n");
    if (ignored) writeFileSync(join(p.repo, ".gitignore"), "docs/adr/\n");
    p.git("add", ".");
    p.git("commit", "-qm", "Existing language");
    const app = open({ repo: p.repo, dir: p.dir, id: "docs", check: ["true"], executor: async job => {
      if (job.slot === "interview") return { kind: "small", text: "Cancel renewal.", testing,
        notes: ignored ? [{ ...term, body: "Do not renew." }, adr] : [term] };
      if (job.slot === "implement") return { kind: "question", text: "What about refunds?" };
      throw new Error(job.slot);
    } });
    try {
      const plan = await app.turn({ type: "say", text: "Cancel renewal." });
      const result = await app.turn({ type: "approve", revision: plan.revision!, build: true });
      expect(result.phase).toBe(ignored ? "blocked" : "decision");
      if (ignored) expect(result.message).toContain("ignored");
      expect(p.git("branch", "--list")).toBe("* main");
    } finally { app.close(); }
  });
}

test("withdrawing an interview ADR leaves the policy and other terms in place", async () => {
  using p = project();
  const text = "Keep billing history.";
  const app = open({ ...p, id: "withdraw", check: ["true"], executor: async job => {
    if (job.slot !== "interview") throw new Error("Unexpected work");
    if (job.conversation.at(-1)?.text === "Remove the other one.") return { kind: "small", text, testing, withdraw: ["Unknown"] };
    return { kind: "small", text, testing, ...(job.approvedNotes ? { withdraw: [adr.title] } : { notes: [term, adr] }) };
  } });
  try {
    const first = await app.turn({ type: "say", text: "Keep the ledger and document why." });
    const ambiguous = await app.turn({ type: "say", text: "Remove the other one." });
    expect(ambiguous.discussion?.[1].text).toContain("/docs");
    expect(ambiguous.revision).toBe(first.revision);
    expect(ambiguous.notes).toEqual(first.notes);
    const next = await app.turn({ type: "say", text: "Keep the policy but leave out the ADR." });
    expect(next.notes).toEqual([term]);
    expect(next.spec).toEqual(first.spec);
    expect(next.revision).not.toBe(first.revision);
    await expect(app.turn({ type: "approve", revision: first.revision!, build: true })).rejects.toThrow("Stale approval");
    expect(p.git("branch", "--list")).toBe("* main");
  } finally { app.close(); }
});

test("only the selected glossary entry leaves a proposal with matching terms and ADRs", async () => {
  using p = project();
  const billing = { kind: "term", context: "billing", title: "Account" } as const;
  const support = { ...billing, context: "support", body: "A customer profile." };
  const decision = { ...adr, context: "billing", title: "Account" };
  const notes = [{ ...billing, body: "A ledger." }, support, decision];
  const proposal = { kind: "small", text: "Keep the ledger.", testing } as const;
  const app = open({ ...p, id: "contexts", check: ["true"], executor: async job => {
    if (job.slot !== "interview") throw new Error("Unexpected work");
    if (!job.approvedNotes) return { ...proposal, notes };
    expect(job.approvedNotes).toEqual(notes);
    const request = job.conversation.at(-1)?.text;
    if (request === "Drop Account.") return { ...proposal, withdraw: ["Account"] };
    if (request === "Drop both definitions.") return { ...proposal, withdraw: [billing, { ...billing, context: "" }] };
    return { ...proposal, withdraw: [billing] };
  } });
  try {
    const say = (text: string) => app.turn({ type: "say", text });
    const first = await say("Keep the ledger and document Account.");
    await app.turn({ type: "approve", revision: first.revision!, build: false });
    for (const request of ["Drop Account.", "Drop both definitions."]) {
      const unchanged = await say(request);
      expect(unchanged.discussion?.[1].text).toContain("/docs");
      expect(unchanged).toMatchObject({ phase: "planned", revision: first.revision, notes, approved: { build: false } });
    }
    const next = await say("Drop only the Billing glossary definition of Account.");
    expect(next.notes).toEqual([support, decision]);
    expect(next.revision).not.toBe(first.revision);
    await expect(app.turn({ type: "approve", revision: first.revision!, build: true })).rejects.toThrow("Stale approval");
    expect(p.git("branch", "--list")).toBe("* main");
  } finally { app.close(); }
});

test("a saved decision protects only its own note, including a differently capitalized refinement", () => {
  const saved = { kind: "term", context: "billing", title: "Cancellation" } as const;
  const draft = { ...term, context: "billing", title: "cancellation" };
  const root = { ...saved, context: "" };
  const s: State = { phase: "testing", conversation: [], message: "", integrated: [], notes: [term, draft],
    map: { destination: "Plan", revision: 1, serial: 1, notes: "", questions: [], conversation: [], fog: [],
      decisions: [{ kind: "answer", id: "A", title: "When?", text: "At expiry.", citations: [], notes: [{ ...saved, body: "At expiry." }] }] } };
  expect(withdrawNotes(s, [term.title]).problem).toContain("/docs");
  expect(withdrawNotes(s, [root, saved]).problem).toContain("saved decision");
  expect(withdrawNotes(s, [root])).toEqual({ notes: [draft] });
  expect(withdrawNotes({ ...s, source: { reference: "ticket", revision: "plan", context: { notes: [term] } } }, [root]).problem)
    .toContain("reference only");
  expect(s.notes).toEqual([term, draft]);
});

test("ACP publishes the spec, then hands off a reviewed ticket without another planning turn", async () => {
  using p = project();
  const calls: string[] = [];
  const host = backend([{ id: "workflow", name: "Workflow", images: false }], options =>
    open({ ...options, dir: p.dir, check: ["true"], executor: async job => {
      calls.push(job.slot);
      if (job.slot === "interview") return { kind: "spec", text: spec.title };
      if (job.slot === "spec") return spec;
      if (job.slot === "slice") return { tickets };
      throw new Error(job.slot);
    } }));
  const signal = new AbortController().signal;
  const start = (id: string) => host.open({ id, cwd: p.repo, resume: false, signal, emit() {} });
  const source = await start("source"), target = await start("target");
  async function say(app: typeof source, input: string) {
    let result = "";
    await app.prompt({ input, images: [], signal, write(chunk) { result += chunk; } });
    return result;
  }
  try {
    const tests = await say(source, "Plan cancellation.");
    expect(await say(source, "/spec")).toContain("No published spec");
    const proposal = await say(source, "/tests " + commandName(tests, "tests"));
    expect(await say(source, "/spec")).toContain(spec.body);
    expect(await say(source, "/tickets")).toContain("No saved tickets");
    const revision = commandName(proposal, "plan");
    await say(source, "/plan " + revision);
    const listing = await say(source, "/tickets");
    expect(listing.match(/\/ticket /g)).toHaveLength(1);
    const ticket = commandName(listing, "ticket");
    expect(ticket).not.toBe(revision);
    expect(await say(target, "/ticket invalid")).toContain("reference");
    const draft = await say(target, "/ticket " + ticket);
    expect(draft).toContain(tickets[0].title);
    expect(draft).toContain(spec.body);
    const received = commandName(draft, "plan");
    expect(received).not.toBe(revision);
    for (const foreign of [revision, ticket]) {
      expect(await say(target, "/build " + foreign)).toContain("No action taken");
    }
    await say(target, "/plan " + received);
    const status = await say(target, "/status");
    expect(status).toContain(ticket);
    expect(status).not.toContain("sha256:");
    expect(status).toContain(tickets[0].body);
    expect(await say(target, "/tickets")).not.toContain("/ticket ");
    expect(calls).toEqual(["interview", "spec", "slice"]);
  } finally { await source.close(); await target.close(); }
}, 20000);
