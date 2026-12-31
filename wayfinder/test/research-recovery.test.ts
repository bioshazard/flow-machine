import { expect, test } from "bun:test";
import type { Effort, Executor } from "../application/ports.ts";
import { open } from "../compose.ts";
import { project } from "./subscriptions.ts";

const terms = { id: "terms", kind: "research", title: "Terms", question: "When does paid time end?", blockedBy: [] };
const access = { id: "access", kind: "grilling", title: "Access", question: "Keep paid access?", blockedBy: [terms.id] };
const channel = { id: "channel", kind: "grilling", title: "Channel", question: "Web only?", blockedBy: [] };
const finding = { kind: "found", text: "Paid through expiry.", markdown: "Paid through expiry. [1]", citations: ["subscription.js"] };

function scenario({ repo, dir }: ReturnType<typeof project>, mode: "independent" | "dependent" | "failed" = "independent") {
  const attempts: AbortSignal[] = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const histories: (string | undefined)[] = [];
  const executor: Executor = async (job, _instructions, _model, _cwd, signal, _hooks, policy) => {
    switch (job.slot) {
      case "interview": return { kind: "wayfinder", text: "Plan cancellation." };
      case "plan": return { kind: "draft", text: "Review the map.", destination: "", notes: "", fog: [],
        reopen: [], questions: mode === "dependent" ? [terms, access] : [terms, access, channel] };
      case "research":
        attempts.push(signal);
        started.resolve();
        await release.promise;
        return finding;
      case "grill":
        expect(job.question.id).toBe(channel.id);
        if (mode === "failed") {
          await Bun.sleep(0); // Let the lookup finish while this turn still owns the checkpoint.
          throw new Error("Interview offline");
        }
        histories.push(policy?.planning?.history);
        policy?.planning?.stage?.("private channel discussion " + histories.length);
        return { kind: "ask", text: job.conversation.length ? "Include mobile browsers?" : channel.question, followUp: [] };
      default: throw new Error("Unexpected job " + job.slot);
    }
  };
  const connect = (resume = false) => open({ repo, dir, id: "cancel", check: ["true"], executor, resume });
  async function saveChart(app: Effort, signal?: AbortSignal) {
    await app.turn({ type: "say", text: "Plan cancellation." });
    const draft = await app.turn({ type: "say", text: "Yes." }, signal);
    return app.turn({ type: "say", text: "/review save " + draft.map!.pending!.id }, signal);
  }
  async function begin(app: Effort) {
    // Let a serial implementation finish instead of hanging.
    const watchdog = setTimeout(release.resolve, 10_000);
    try {
      const first = await saveChart(app);
      expect(first.map?.active).toBe(channel.id);
    } finally { clearTimeout(watchdog); }
    expect(attempts).toHaveLength(1);
    expect(attempts[0].aborted).toBe(false);
    expect(app.tickets.read("decision", terms.id)?.status).toBe("open");
  }
  return { connect, begin, saveChart, started: started.promise, attempts, histories, finish: release.resolve };
}

test("idle research publishes a cited decision without replacing the current interview or its private history", async () => {
  using p = project();
  const f = scenario(p);
  const app = f.connect();
  try {
    await f.begin(app);
    const followUp = await app.turn({ type: "say", text: "Web only." });
    f.finish();
    await Bun.sleep(0);
    expect(app.tickets.read("decision", terms.id)).toMatchObject({
      status: "resolved", answer: finding.text, citations: finding.citations,
    });
    expect(app.state().map).toMatchObject({ active: channel.id, conversation: followUp.map!.conversation,
      decisions: [{ id: terms.id, kind: "answer", text: finding.text, citations: finding.citations }] });
    expect(app.tickets.read("decision", access.id)?.status).toBe("open");
  } finally { await app.close(); }

  const resumed = f.connect(true);
  try {
    expect(resumed.state().map?.active).toBe(channel.id);
    expect(resumed.tickets.read("decision", terms.id)?.status).toBe("resolved");
    await resumed.turn({ type: "say", text: "Yes, include mobile browsers." });
    expect(f.histories).toEqual([undefined, "private channel discussion 1", "private channel discussion 2"]);
    expect(f.attempts).toHaveLength(1);
  } finally { await resumed.close(); }
});

test("closing aborts unfinished research and only explicit resume retries it alongside the open question", async () => {
  using p = project();
  const f = scenario(p);
  const app = f.connect();
  try { await f.begin(app); }
  finally { await app.close(); }
  expect(f.attempts[0].aborted).toBe(true);
  f.finish(); // An executor can return late even after its invocation was cancelled.

  const resumed = f.connect(true);
  try {
    expect(resumed.state().map?.active).toBe(channel.id);
    await resumed.turn({ type: "say", text: "/map" });
    expect(f.attempts).toHaveLength(1);
    expect(resumed.tickets.read("decision", terms.id)?.status).toBe("open");
    const current = await resumed.turn({ type: "resume" });
    expect(current.map?.active).toBe(channel.id);
    expect(f.attempts).toHaveLength(2);
    expect(f.histories).toHaveLength(1);
    await Bun.sleep(0);
    expect(resumed.tickets.read("decision", terms.id)?.status).toBe("resolved");
  } finally { await resumed.close(); }
});

test("closing a turn waiting on its only prerequisite aborts the lookup and releases the effort", async () => {
  using p = project();
  const f = scenario(p, "dependent");
  const app = f.connect();
  const turn = f.saveChart(app).then(() => "completed", () => "stopped");
  try {
    await Promise.race([f.started, turn]);
    await app.close();
    expect(f.attempts[0]?.aborted).toBe(true);
    const resumed = f.connect(true);
    try {
      await resumed.turn({ type: "say", text: "/map" });
      expect(await turn).toBe("stopped");
      expect(resumed.tickets.read("decision", terms.id)?.status).toBe("open");
      expect(f.attempts).toHaveLength(1);
    } finally { await resumed.close(); }
  } finally {
    f.finish();
    await turn;
    await app.close();
  }
});

test("a completed lookup survives an independent interview failure and immediate reconnect", async () => {
  using p = project();
  const f = scenario(p, "failed");
  const app = f.connect();
  f.finish();
  try { await expect(f.saveChart(app)).rejects.toThrow("Interview offline"); }
  finally { await app.close(); }

  const resumed = f.connect(true);
  try {
    expect(resumed.tickets.read("decision", terms.id)).toMatchObject({
      status: "resolved", answer: finding.text, citations: finding.citations,
    });
    expect(resumed.state().map).toMatchObject({ active: channel.id, conversation: [], decisions: [{ id: terms.id }] });
    expect(resumed.tickets.read("decision", channel.id)?.status).toBe("open");
    expect(f.attempts).toHaveLength(1);
  } finally { await resumed.close(); }
});

test("cancelling the foreground wait leaves the background lookup free to publish", async () => {
  using p = project();
  const f = scenario(p, "dependent");
  const app = f.connect();
  const controller = new AbortController();
  try {
    const turn = f.saveChart(app, controller.signal);
    await Promise.race([f.started, turn]);
    controller.abort();
    await expect(turn).rejects.toThrow();
    expect(f.attempts[0].aborted).toBe(false);
    f.finish();
    await Bun.sleep(0);
    expect(app.tickets.read("decision", terms.id)?.status).toBe("resolved");
    expect(f.attempts).toHaveLength(1);
  } finally { await app.close(); }
});
