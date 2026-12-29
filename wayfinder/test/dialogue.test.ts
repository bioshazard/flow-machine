import { expect, test } from "bun:test";
import { gitIntegration } from "../adapters/git.ts";
import type { Job } from "../application/ports.ts";
import { open } from "../compose.ts";
import { implement, project, testing } from "./subscriptions.ts";

test("delivery questions, follow-ups and re-presenting a saved answer leave consent alone", async () => {
  using p = project();
  const question = "Which interface should we check?";
  const explanation = "The API would prove that billing stops. The library only checks renewal.";
  const answer = "Check the billing API.";
  const replacement = "Check only the library.";
  const workers: Extract<Job, { slot: "implement" }>[] = [];
  const start = () => open({
    ...p, id: "answer", model: "scripted", check: ["true"],
    async executor(job, _, _model, cwd) {
      switch (job.slot) {
        case "interview": return { kind: "small", text: "Cancel renewal.", testing };
        case "implement":
          workers.push(job);
          if (!job.clarifications) return { kind: "question", text: question };
          implement(cwd!, "A");
          return { kind: "candidate", text: "Cancelled." };
        case "discuss": {
          expect(job.situation).toBe("clarification");
          expect(job.context).toContain(question);
          switch (job.conversation.at(-1)?.text) {
            case "Do the former.":
              expect(job.conversation.at(-2)?.text).toBe(explanation);
              return { kind: "answer", text: answer };
            case "Go ahead.": return { kind: "present", text: "Review continuation." };
            case replacement: return { kind: "answer", text: replacement };
            default: return { kind: "explain", text: explanation };
          }
        }
        case "specReview": return { findings: [], summary: "OK", question: "" };
        case "standardsReview": return { findings: [], summary: "OK", observations: [] };
      }
    },
  });
  let app = start();
  try {
    const say = (text: string) => app.turn({ type: "say", text });
    const approve = (revision: string, build = true) => app.turn({ type: "approve", revision, build });
    const paused = await approve((await say("Cancel renewal.")).revision!);
    const { discussion, ...same } = await say("Why does that matter?");
    expect(discussion?.[1].text).toBe(explanation);
    expect(same).toEqual(paused);
    app.close();
    app = start();
    const draft = await say("Do the former.");
    expect(draft.clarifications).toEqual([{ question, answer }]);
    expect(draft.discussion).toBeUndefined();
    expect(draft.approved).toBeUndefined();
    expect(await say("Is that enough?")).toMatchObject(draft);
    const saved = await approve(draft.revision!, false);
    expect(saved.discussion).toBeUndefined();
    expect(await say("What would we miss?")).toMatchObject(saved);
    expect(await say("Go ahead.")).toEqual(saved);
    const edit = await say(replacement);
    expect(edit.phase).toBe("approval");
    expect(edit.approved).toBeUndefined();
    expect(edit.clarifications).toEqual([{ question, answer: replacement }]);
    await expect(approve(saved.revision!)).rejects.toThrow("Stale approval");
    expect(workers).toHaveLength(1);
    expect((await approve(edit.revision!)).phase).toBe("delivered");
    expect(workers[1].clarifications).toEqual(edit.clarifications);
    const history = workers[1].conversation!.map(m => m.text);
    expect(history).not.toContain(explanation);
    expect(history).not.toContain(answer);
    expect(history).not.toContain("Why does that matter?");
  } finally { app.close(); }
}, 20_000);

for (const exhausted of [false, true]) {
  test("discussing a blocker, pending integration and " + (exhausted ? "exhausted correction" : "delivery") + " never retries", async () => {
    using p = project();
    let attempts = 0, advances = 0;
    const finding = { requirementQuote: "Cancel renewal.", detail: "Renewal continues." };
    const app = open({
      ...p, id: "progress", model: "scripted", check: [process.execPath, "check.js"],
      integration(options) {
        const git = gitIntegration(options);
        return { ...git, async advance(...args) {
          if (++advances === 1) throw new Error("Lost connection");
          await git.advance(...args);
        } };
      },
      async executor(job, _, _model, cwd) {
        switch (job.slot) {
          case "interview": return { kind: "ticket", text: "Cancel renewal.", testing };
          case "implement":
            if (++attempts === 1) return { kind: "blocked", text: "Service unavailable." };
            implement(cwd!, attempts === 2 ? "A" : "B");
            return { kind: "candidate", text: "Ready." };
          case "specReview": return { findings: exhausted ? [finding] : [], summary: "Renewal checked.", question: "" };
          case "standardsReview": return { findings: [], summary: "Rules met.", observations: [] };
          case "discuss":
            if (job.situation === "review") {
              expect(job.context).toContain("subscription checks passed");
              expect(job.context).toContain("Rules met.");
              expect(job.context).toContain("Renewal checked.");
              if (exhausted) expect(job.context).toContain(finding.detail);
            } else {
              expect(job.situation).toBe("progress");
              expect(job.context).toContain(advances ? "pendingIntegration" : "Service unavailable.");
            }
            return { kind: "explain", text: "Here is the saved evidence." };
        }
      },
    });
    try {
      const ask = async () => {
        const before = app.state();
        const { discussion, ...after } = await app.turn({ type: "say", text: "What happened? Try again?" });
        expect(discussion?.[1].text).toContain("saved evidence");
        expect(after).toEqual(before);
      };
      const plan = await app.turn({ type: "say", text: "Cancel renewal." });
      await app.turn({ type: "approve", revision: plan.revision!, build: true });
      await ask();
      expect(attempts).toBe(1);
      await expect(app.turn({ type: "resume" })).rejects.toThrow("Lost connection");
      await ask();
      expect(advances).toBe(1);
      const final = await app.turn({ type: "resume" });
      expect(final.phase).toBe(exhausted ? "blocked" : "delivered");
      await ask();
      expect(advances).toBe(exhausted ? 3 : 2);
    } finally { app.close(); }
  }, 20_000);
}
