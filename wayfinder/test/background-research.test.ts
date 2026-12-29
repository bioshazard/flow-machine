import { expect, test } from "bun:test";
import type { Executor, Job, ObjectStore } from "../application/ports.ts";
import { open } from "../compose.ts";
import type { Question } from "../domain/planning.ts";
import { project } from "./subscriptions.ts";

const terms: Question = { id: "terms", title: "Terms", kind: "research", question: "When does paid time end?", blockedBy: [] };
const access: Question = { id: "access", title: "Access", kind: "grilling", question: "Keep paid access?", blockedBy: [terms.id] };
const receipt: Question = { id: "receipt", title: "Receipt", kind: "grilling", question: "Email a receipt?", blockedBy: [] };
const undo: Question = { id: "undo", title: "Undo", kind: "prototype-logic", question: "Allow undo?", blockedBy: [] };
const finding = { kind: "found", text: "Paid time lasts until expiry.", markdown: "Paid time lasts until expiry. [1]", citations: ["terms.md"] };
const privateNotes = "Private receipt interview notes";
const rawSource = "Private billing source material";

function fixture(p: ReturnType<typeof project>, questions: Question[], research: (id: string) => Promise<unknown>, objects?: ObjectStore) {
  const lookups: string[] = [];
  const dependent: Extract<Job, { slot: "grill" }>[] = [];
  const executor: Executor = async (job, _, _model, _cwd, signal, hooks, policy) => {
    switch (job.slot) {
      case "interview": return { kind: "wayfinder", text: "Plan cancellation." };
      case "plan": return { kind: "draft", text: "Review the map.", destination: "", notes: "", fog: [], reopen: [], questions };
      case "research": {
        lookups.push(job.question.id);
        expect(policy?.planning).toBeUndefined();
        const result = await research(job.question.id);
        signal.throwIfAborted();
        hooks.model(job)("completed", rawSource);
        return result;
      }
      case "grill":
        if (job.question.id === access.id) {
          expect(policy?.planning?.history).toBeUndefined();
          dependent.push(job);
        }
        if (!job.conversation.length) {
          if (job.question.id === receipt.id) policy?.planning?.stage?.(privateNotes);
          return { kind: "ask", text: job.question.question, followUp: [] };
        }
        if (job.question.id === receipt.id) expect(policy?.planning?.history).toBe(privateNotes);
        return { kind: "answer", text: job.prototype ? "Allow undo." : "Email a receipt.", followUp: [] };
      case "logic": return {
        title: "Undo", question: undo.question, actions: ["Undo"],
        states: ["Cancelled", "Active"].map(name => ({ name, fields: [{ label: "Status", value: name }] })),
        transitions: [{ from: "Cancelled", action: "Undo", to: "Active", feedback: "Renewal restored." }],
        scenarios: [{ title: "Undo", description: "Restore renewal.", steps: ["Undo"] }],
      };
      default: throw new Error("Unexpected " + job.slot);
    }
  };
  const options = { repo: p.repo, dir: p.dir, id: "billing", executor, objects, check: ["true"] };
  const effort = open(options);
  const say = (text: string) => effort.turn({ type: "say", text });
  const save = () => say("/review save " + effort.state().map!.pending!.id);
  return { options, effort, say, save, lookups, dependent, async begin() {
    await say("Help customers cancel.");
    await say("Yes.");
    return save();
  } };
}

test("the operator answers an independent question and tries a demo while terms research runs across turns", async () => {
  using p = project();
  const release = Promise.withResolvers<void>();
  let running = false;
  const f = fixture(p, [terms, access, receipt, undo], async () => {
    running = true;
    await release.promise;
    running = false;
    return finding;
  });
  // This only breaks a deadlock in a serial implementation. A loaded runner
  // can spend several seconds doing real Git work before reaching the demo.
  const watchdog = setTimeout(release.resolve, 10_000);
  try {
    const first = await f.begin();
    expect(running).toBe(true);
    expect(first.message).toContain(receipt.question);
    expect(JSON.stringify(first)).not.toContain(privateNotes);
    expect((await f.say("Yes, email it.")).map?.pending).toBeDefined();
    expect(running).toBe(true);
    const demo = await f.save();
    expect(demo.prototype?.artifact).toBeDefined();
    expect(running).toBe(true);
    expect(f.lookups).toEqual([terms.id]);
    expect(f.dependent).toHaveLength(0);
    expect(f.effort.tickets.read("decision", terms.id)?.status).toBe("open");

    await f.say("Keep undo.");
    expect(running).toBe(true);
    release.resolve();
    const next = await f.save();
    expect(next.message).toBe(access.question);
    const answer = { id: terms.id, title: terms.title, kind: "answer" as const, text: finding.text, citations: finding.citations };
    expect(f.dependent.map(job => job.prerequisites)).toEqual([[answer]]);
    expect(next.map!.decisions.filter(d => d.id === terms.id)).toEqual([{ ...answer, researchRef: expect.stringMatching(/^sha256:/) }]);
    for (const text of [privateNotes, rawSource]) expect(JSON.stringify([f.dependent, next])).not.toContain(text);
  } finally {
    clearTimeout(watchdog);
    release.resolve();
    await f.effort.close();
  }

  const resumed = open({ ...f.options, resume: true });
  try {
    expect(resumed.state().map?.active).toBe(access.id);
    expect(resumed.tickets.read("decision", terms.id)).toMatchObject({ status: "resolved", citations: finding.citations });
    const map = await resumed.turn({ type: "say", text: "/map" });
    expect(map.message).toContain(finding.text);
    expect(map.message).toContain("/research terms");
    expect(map.message).not.toContain(finding.citations[0]);
    expect(await resumed.readResearch!(terms.id)).toContain(finding.citations[0]);
    for (const text of [privateNotes, rawSource]) expect(JSON.stringify(map)).not.toContain(text);
    expect(f.lookups).toEqual([terms.id]);
    expect(f.dependent).toHaveLength(1);
  } finally { await resumed.close(); }
});

test("a failed lookup leaves the receipt answer intact and retry keeps the successful sibling", async () => {
  using p = project();
  const law: Question = { ...terms, id: "law", title: "Law", question: "What notice is required?" };
  let offline = true;
  const f = fixture(p, [terms, law, { ...access, blockedBy: [terms.id, law.id] }, receipt], async id => {
    if (id === terms.id) return finding;
    if (offline) throw new Error("Notice service offline");
    return { kind: "found", text: "Give notice.", markdown: "Give notice. [1]", citations: ["notice.md"] };
  });
  try {
    expect((await f.begin()).message).toContain(receipt.question);
    await f.say("Yes.");
    await expect(f.save()).rejects.toThrow("Notice service offline");
    expect(f.effort.tickets.read("decision", receipt.id)?.status).toBe("resolved");
    expect(f.effort.tickets.read("decision", terms.id)?.status).toBe("resolved");
    expect(f.effort.tickets.read("decision", law.id)?.status).toBe("open");
    expect(f.dependent).toHaveLength(0);
    offline = false;
    const next = await f.effort.turn({ type: "resume" });
    expect(next.message).toContain(access.question);
    expect(f.lookups).toEqual([terms.id, law.id, law.id]);
    expect(f.dependent.map(job => job.prerequisites.flatMap(d => d.citations))).toEqual([["terms.md", "notice.md"]]);
  } finally { await f.effort.close(); }
});

test("an uncited claim fails its own run and leaves the dependent question closed to interviewing", async () => {
  using p = project();
  const f = fixture(p, [terms, access], async () => ({ ...finding, citations: [] }));
  try {
    await expect(f.begin()).rejects.toThrow("verified citation");
    expect(f.dependent).toHaveLength(0);
    expect(f.effort.tickets.read("decision", terms.id)?.status).toBe("open");
  } finally { await f.effort.close(); }
});

test("failure to store the note leaves the ticket open and retry can use a project object store", async () => {
  using p = project();
  let saved = "";
  let offline = true;
  const reads: string[] = [];
  const f = fixture(p, [terms, access], async () => finding, {
    async put(markdown) {
      if (offline) throw new Error("Storage offline");
      saved = markdown;
      return "private-key";
    },
    async get(key) { reads.push(key); return saved; },
  });
  try {
    await expect(f.begin()).rejects.toThrow("Could not store research");
    expect(f.effort.tickets.read("decision", terms.id)).toMatchObject({ status: "open" });
    expect(f.dependent).toHaveLength(0);
    offline = false;
    await f.effort.turn({ type: "resume" });
    expect(saved).toContain(finding.markdown);
    expect(f.effort.tickets.read("decision", terms.id)).toMatchObject({ status: "resolved", researchRef: "private-key" });
    expect(JSON.stringify(f.dependent)).not.toContain("private-key");
    expect(await f.effort.readResearch!("private-key")).toBeUndefined();
    expect(reads).toEqual([]);
    expect(await f.effort.readResearch!(terms.id)).toBe(saved);
    expect(reads).toEqual(["private-key"]);
  } finally { await f.effort.close(); }
});
