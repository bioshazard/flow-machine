import { researchPool } from "../application/research.ts";
import { expect, test } from "bun:test";
import { createActor, toPromise } from "xstate";
import { workflow } from "../application/machine.ts";
import type { Command, Job, Ports, State } from "../application/ports.ts";
import type { Output } from "../domain/contracts.ts";
import { spec, testing, tickets } from "./subscriptions.ts";

const brief = "Can a customer undo cancellation before renewal?";
const report = "Try undoing cancellation before and after expiry.";
const logic = { kind: "prototype-logic", text: brief } as const;
const ui = { kind: "prototype-ui", text: brief } as const;
const assignment = { kind: "small", text: "Allow undo until expiry.", testing } as const;
const verify = { type: "verify", origin: "http://localhost:3000" } as const;
const resume = { type: "resume" } as const;
const back = { type: "back" } as const;

function fixture(...answers: Output<"interview">[]) {
  let state: State = { phase: "new", conversation: [], message: "", integrated: [] };
  const jobs: Job[] = [];
  const demos: string[] = [];
  const env = { base: "main", file: "", interrupt: false };
  function unexpected(): never { throw new Error("Unexpected work"); }
  const objects = { put: unexpected, get: unexpected };
  const ports: Ports = {
    implementationWorkers: 2,
    project: { root: "/project", effort: "test" },
    objects, research: researchPool(objects).forTurn(job => ports.invoke(job)),
    planningHistory: () => undefined,
    documents: unexpected, tickets: { read: unexpected, list: unexpected, create: unexpected, update: unexpected, delete: unexpected,
      saveSpec() {}, readSpec: unexpected, reference: unexpected, savePlan: unexpected, readAssignment: unexpected,
      transaction: write => write() },
    check: ["test"], signal: new AbortController().signal,
    save(s) { state = structuredClone(s); },
    revision: value => String(Bun.hash(JSON.stringify(value))),
    onWorker: unexpected, progress() {},
    git: {
      async baseline() { return "ready"; }, initialize: unexpected,
      async base() { return env.base; },
      head: unexpected, prepare: unexpected, inspect: unexpected,
      combine: unexpected, resolve: unexpected, verifyChild: unexpected, advance: unexpected, prune: unexpected,
    },
    invoke: (async (job: Job) => {
      jobs.push(job);
      if (job.slot === "discuss") return { kind: "explain", text: job.context.includes("/resume") ? "Use /resume" : "Use /verify first." };
      if (job.slot === "interview") return answers.shift() ?? unexpected();
      if (job.slot === "spec") return spec;
      if (job.slot === "slice") return { tickets };
      return unexpected();
    }) as Ports["invoke"],
    prototype: {
      async prepare(kind, question) {
        expect(state).toMatchObject({ phase: "prototyping", base: env.base, prototype: { kind, brief: question } });
        demos.push(question);
        if (env.interrupt) throw new Error("Interrupted");
        env.file = "artifact-" + demos.length;
        return { artifact: env.file, commit: "demo-parent-1", report, instructions: "Source branch: private/cancel" };
      },
      locate(id) { return id === env.file ? "/private/demo.html" : undefined; },
      async verify(id, origin) { expect([id, origin]).toEqual([env.file, verify.origin]); },
    },
  };
  async function turn(input: Command) {
    // Recreate the actor from the last checkpoint on every turn, including retries.
    const { machine, finish } = workflow(ports, state, input);
    const actor = createActor(machine);
    const output = toPromise(actor);
    actor.start();
    return output.finally(finish);
  }
  return { jobs, demos, env, ports, turn, say: (text: string) => turn({ type: "say", text }), get state() { return state; } };
}

test("questions stay with a standalone prototype until the operator settles the behavior", async () => {
  const question = "What does this button do?";
  const explanation = "It restores renewal. Keep it available until expiry?";
  const verdict = "Keep undo until expiry to let customers restore renewal.";
  const f = fixture(logic, { kind: "question", text: explanation, verdict: "" }, { kind: "spec", text: "Undo before expiry.", verdict });
  const request = "Show cancellation behavior.";
  expect(await f.say(request)).toMatchObject({ phase: "prototype", message: expect.stringContaining("private/cancel") });
  expect((await f.turn(resume)).phase).toBe("prototype");
  expect(f.demos).toEqual([brief]);
  await expect(f.turn(verify)).rejects.toThrow("Only UI");
  const source = { kind: "partial" as const, text: "Undo restores renewal.", unresolved: ["What about expired plans?"] };
  const invoke = f.ports.invoke;
  f.ports.invoke = (job, options) => {
    if (job.slot === "interview" && job.prototype) options?.onSource?.(source);
    return invoke(job, options);
  };
  const exploring = await f.say(question);
  expect(exploring).toMatchObject({ phase: "prototype", message: explanation, prototype: { artifact: "artifact-1" } });
  expect(exploring.sourceFindings).toEqual([source]);
  expect(exploring.evidence).toBeUndefined();
  expect(exploring.revision).toBeUndefined();
  expect((await f.turn(resume)).prototype).toEqual(exploring.prototype);
  const draft = await f.say("Yes, keep it.");
  const prototype = { kind: "logic", brief, report, artifact: "artifact-1", commit: "demo-parent-1" };
  expect(f.jobs[1]).toMatchObject({ slot: "interview", prototype });
  expect(f.jobs[2]).toMatchObject({ slot: "interview", prototype, conversation: [
    { role: "user", text: request }, { role: "user", text: question },
    { role: "assistant", text: explanation }, { role: "user", text: "Yes, keep it." },
  ] });
  expect(draft.phase).toBe("testing");
  const result = await f.turn({ type: "confirmTesting", id: draft.testingId! });
  expect(result.sourceFindings).toEqual([source]);
  expect(JSON.stringify(f.jobs)).not.toContain(source.text);
  expect(result).toMatchObject({ phase: "approval", evidence: [{ kind: "logic", brief, verdict, report, artifact: "artifact-1" }] });
  expect(result.message).toContain(verdict);
  expect(result.conversation).toContainEqual({ role: "user", text: "Yes, keep it." });
  expect(JSON.stringify(f.jobs.slice(3))).not.toContain(question);
  expect(result.prototype).toBeUndefined();
  expect(result.approved).toBeUndefined();
  expect(f.jobs.map(j => j.slot)).toEqual(["interview", "interview", "interview", "spec", "slice"]);
  expect(f.jobs[0]).not.toHaveProperty("prototype");
  expect(JSON.stringify(result.conversation)).not.toMatch(/artifact-|private/);
  for (const job of f.jobs.slice(3)) expect(job).toMatchObject({ evidence: result.evidence });
  expect(JSON.stringify(f.jobs)).not.toContain("private/cancel");
});

test("leaving a new demo preserves both decisions until a revised agreement replaces one", async () => {
  const undo = "Keep undo until expiry.";
  const receipt = "Email a receipt.";
  const receiptBrief = "When should we send a receipt?";
  const revised = "End undo after one day. Email a receipt.";
  const f = fixture(
    logic, { kind: "question", text: "What about receipts?", verdict: undo },
    { ...logic, text: receiptBrief }, { ...assignment, verdict: receipt },
    logic, { kind: "question", text: "This shows a one-day window." },
    { kind: "spec", text: revised, supersede: [1] },
  );
  await f.say("Show me undo.");
  await f.say("Allow it through the paid period.");
  await f.say("Show me receipts.");
  const old = await f.say("Send one.");
  expect(old.evidence).toHaveLength(2);
  await f.say("Try another undo window.");
  await f.say("How long is it?");
  const left = await f.turn(back);
  expect(left.evidence).toEqual(old.evidence);
  const draft = await f.say("Limit undo to a day.");
  expect(f.jobs.at(-2)).toMatchObject({ slot: "interview", priorVerdicts: [
    { id: 1, brief, verdict: undo }, { id: 2, brief: receiptBrief, verdict: receipt },
  ] });
  expect(f.jobs.at(-1)).toMatchObject({ slot: "spec", agreement: revised, evidence: [old.evidence![1]] });
  const current = await f.turn({ type: "confirmTesting", id: draft.testingId! });
  expect(f.jobs.at(-1)).toMatchObject({ slot: "slice", evidence: [old.evidence![1]] });
  expect(current.evidence).toEqual([old.evidence![1]]);
  expect(current.message).toContain(receipt);
  expect(current.message).not.toContain(undo);
  await expect(f.turn({ type: "approve", revision: old.revision!, build: true })).rejects.toThrow("Stale approval");
});

test("only an accepted replacement verdict retires the earlier artifact", async () => {
  const f = fixture(logic, { ...assignment, verdict: "Keep the old button." }, logic, logic,
    { kind: "question", text: "Send a receipt?", verdict: "Keep the new button.", supersede: [1] },
    assignment);
  await f.say("Show me undo.");
  const old = await f.say("Keep this one.");
  expect((await f.say("Try a different button.")).evidence).toEqual(old.evidence);
  expect((await f.say("Show one more.")).evidence).toEqual(old.evidence);
  const settled = await f.say("Replace the old button with this one.");
  expect(settled.evidence).toMatchObject([{ artifact: "artifact-3", verdict: "Keep the new button." }]);
  const next = await f.say("No receipt.");
  expect(f.jobs.at(-1)).toMatchObject({ priorVerdicts: [{ id: 1, brief, verdict: "Keep the new button." }] });
  expect(next.evidence).toEqual(settled.evidence);
  expect(next.message).not.toContain("Keep the old button.");
});

test("a new scenario replaces the demo without carrying forward an exploratory reply", async () => {
  const followUp = "Can you show me an expired subscription?";
  const f = fixture(logic, { kind: "question", text: "Yes. Try the expiry action." },
    { kind: "prototype-logic", text: "Start at expiry. Can undo still run?" },
    { ...assignment, verdict: "Hide undo at expiry." });
  await f.say("Show me cancellation.");
  await f.say(followUp);
  const revised = await f.say("Start with an expired one instead.");
  expect(revised.phase).toBe("prototype");
  expect(revised.prototype?.artifact).toBe("artifact-2");
  expect(revised.prototype?.discussion).toBeUndefined();
  expect(revised.evidence).toBeUndefined();
  const next = await f.say("Hide it at expiry.");
  expect(JSON.stringify(f.jobs.at(-1))).not.toContain(followUp);
  expect(next.evidence).toHaveLength(1);
  expect(next.evidence![0]).toMatchObject({ artifact: "artifact-2", verdict: "Hide undo at expiry." });
});

test("interruption and artifact replacement cannot preserve an old approval or verification", async () => {
  const f = fixture(assignment, ui, { ...assignment, verdict: "Keep the undo button." });
  const old = await f.say("Allow undo.");
  const approve = { type: "approve", revision: old.revision!, build: true } as const;
  f.env.interrupt = true;
  await expect(f.say("Show me an undo screen first.")).rejects.toThrow("Interrupted");
  expect(f.state.phase).toBe("prototyping");
  await expect(f.turn(approve)).rejects.toThrow("Stale approval");
  expect((await f.say("Looks good.")).discussion?.[1].text).toContain("/resume");
  f.env.interrupt = false;
  await f.turn(resume);
  expect((await f.say("Looks good.")).discussion?.[1].text).toContain("/verify");
  await f.turn(verify);
  expect((await f.turn(resume)).prototype).toMatchObject({ verified: true, verifiedOrigin: verify.origin });
  f.env.file = "";
  await expect(f.say("Looks good.")).rejects.toThrow("/resume");
  expect((await f.turn(resume)).prototype?.verified).toBeUndefined();
  expect((await f.say("Looks good.")).discussion?.[1].text).toContain("/verify");
  await f.turn(verify);
  const next = await f.say("Keep it.");
  expect(next.phase).toBe("approval");
  expect(next.revision).not.toBe(old.revision);
  await expect(f.turn(approve)).rejects.toThrow("Stale approval");
  expect(f.jobs.map(j => j.slot)).toEqual(["interview", "interview", "discuss", "discuss", "discuss", "interview"]);
});

test("moving the project invalidates the demo, but leaving it preserves the original question", async () => {
  const f = fixture(logic, { kind: "question", text: "Undo restores renewal." }, assignment);
  const intent = "I need a cancellation flow.";
  await f.say(intent);
  await f.say("What does undo mean?");
  f.env.base = "changed";
  await expect(f.say("Keep it.")).rejects.toThrow("/back");
  await expect(f.turn(resume)).rejects.toThrow("/back");
  const result = await f.turn(back);
  expect(result.phase).toBe("question");
  expect(result.conversation[0].text).toBe(intent);
  expect(result.prototype).toBeUndefined();
  expect(result.evidence).toBeUndefined();
  expect(f.jobs).toHaveLength(2);
  expect((await f.say("Just implement undo.")).phase).toBe("approval");
  expect(JSON.stringify(f.jobs.at(-1))).not.toContain("What does undo mean?");
  await expect(f.turn(back)).rejects.toThrow("No prototype");
});

test("verification stays active until the UI is checked, and cancellation leaves it unverified", async () => {
  const f = fixture(ui);
  const stop = new AbortController();
  const steps: string[] = [];
  f.ports.signal = stop.signal;
  f.ports.onStep = step => {
    steps.push(step);
    return status => steps.push(status);
  };
  f.ports.prototype.verify = async () => {
    expect(steps).toEqual(["verify"]);
    stop.abort(new Error("stop"));
    stop.signal.throwIfAborted();
  };
  await f.say("Compare cancellation screens.");
  expect(steps).toEqual([]);
  await expect(f.turn(verify)).rejects.toThrow("stop");
  expect(steps).toEqual(["verify", "cancelled"]);
  expect(f.state.prototype?.verified).toBeUndefined();
});

test("a change during UI verification or feedback invalidates the result", async () => {
  const f = fixture(ui, { ...assignment, verdict: "Keep the first." });
  await f.say("Compare cancellation screens.");
  const original = f.ports.prototype.verify;
  f.ports.prototype.verify = async () => { f.env.file = ""; };
  await expect(f.turn(verify)).rejects.toThrow("/resume");
  expect(f.state.prototype?.verified).toBeUndefined();
  await f.turn(resume);
  f.ports.prototype.verify = original;
  await f.turn(verify);
  const invoke = f.ports.invoke;
  f.ports.invoke = job => {
    f.env.base = "changed";
    return invoke(job);
  };
  await expect(f.say("Keep the first.")).rejects.toThrow("/back");
  expect(f.state.phase).toBe("prototype");
  expect(f.state.evidence).toBeUndefined();
});
