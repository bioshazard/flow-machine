import { expect, test } from "bun:test";
import { fauxAssistantMessage as reply, fauxToolCall } from "@earendil-works/pi-ai";
import { rehearsal } from "./continuity-fixture.ts";
import { project, spec, tickets } from "./subscriptions.ts";

const answer = (result: object) => reply(JSON.stringify(result));
const interview = (kind: string, text: string, verdict?: string) => answer({ kind, text, testing: [], notes: [], verdict });
const opening = "Plan self-service cancellation. Let me try undo first.";
const report = "Subscription access uses an exclusive paidUntil boundary.";
const brief = "Show undo before expiry.";
const question = "Is this a real billing button?";
const explanation = "It only changes the demo.";
const verdict = "Keep undo until expiry to allow a change of mind.";
const followUp = "Should cancelling affect access immediately?";
const agreement = "Allow cancellation and undo before expiry.";
const demo = {
  title: "Undo cancellation", question: brief, actions: ["Undo"],
  states: ["Cancelled", "Renewing"].map(name => ({ name, fields: [{ label: "Renewal", value: name }] })),
  transitions: [{ from: "Cancelled", action: "Undo", to: "Renewing", feedback: "Renewal restored." }],
  scenarios: [{ title: "Undo", description: "Try restoring renewal.", steps: ["Undo"] }],
};

test("a UI retry keeps the brief and publishes only the new worker's files", async () => {
  using p = project();
  const { provider, turn } = rehearsal(p);
  const write = (path: string, content: string) =>
    reply(fauxToolCall("write", { path, content }), { stopReason: "toolUse" });
  const question = "Compare two ways to show the last paid day.";
  provider.setResponses([
    interview("prototype-ui", question), write("stale.js", "// incomplete"), reply("{"),
    write("index.html", '<div data-prototype="__PROTOTYPE__">Choose a date</div>'),
    answer({ route: "/", command: "bun serve.ts", variants: [{ key: "A", name: "Calendar" }, { key: "B", name: "Date" }] }),
  ]);
  await expect(turn({ type: "say", text: question })).rejects.toThrow("invalid JSON");
  expect(p.git("worktree", "list", "--porcelain")).not.toContain("detached");
  const { prototype } = await turn({ type: "resume" });
  expect(prototype?.brief).toBe(question);
  expect(p.git("diff", "--name-only", p.base, prototype!.commit!)).toBe("index.html");
  expect(p.git("show", prototype!.commit! + ":index.html")).not.toContain("__PROTOTYPE__");
  expect(p.git("status", "--porcelain")).toBe("");
});

for (const route of ["a verdict", "a verdict with a follow-up", "/back"]) {
  test("a fresh prototype returns to the original interview after " + route, async () => {
    const back = route === "/back";
    const direct = route === "a verdict";
    using p = project();
    const { provider, requests, turn } = rehearsal(p);
    provider.setResponses([
      reply(fauxToolCall("scout_project", { question: "How does access expire?" }), { stopReason: "toolUse" }),
      answer({ kind: "found", unresolved: [], text: report }), interview("prototype-logic", brief), answer(demo),
      interview("question", explanation, ""),
      ...(!direct && !back
        ? [interview("question", followUp, verdict), answer({ kind: "spec", text: agreement, testing: [], notes: [], supersede: [] })]
        : [interview("spec", agreement, direct ? verdict : undefined)]),
      answer(spec), answer({ tickets }),
    ]);
    const say = (text: string) => turn({ type: "say", text });
    const { prototype } = await say(opening);
    expect(prototype?.artifact).toBeTruthy();
    const worker = requests.at(-1)!;
    expect(worker.history).toContain(brief);
    expect(worker.history).not.toContain(opening);
    expect(worker.history).not.toContain(report);
    expect((await say(question)).message).toBe(explanation);
    expect(requests.at(-1)!.tools).toContain("read_prototype");
    let response = "Yes, keep it.";
    const resumed = [opening, report];
    if (!direct) {
      const prompt = back ? await turn({ type: "back" }) : await say(response);
      expect(prompt.phase).toBe("question");
      if (back) expect(prompt.message).toContain("set aside");
      else {
        expect(prompt.message).toBe(followUp);
        resumed.push(verdict);
      }
      response = back ? "Decide without the demo. Allow undo before expiry." : "No, keep access until expiry.";
      resumed.push(prompt.message, response);
    }
    const draft = await say(response);
    expect(draft.phase).toBe("testing");
    if (back) expect(draft.evidence).toBeUndefined();
    else expect(draft.evidence).toMatchObject([{ verdict, artifact: prototype!.artifact, commit: prototype!.commit }]);
    const writer = requests.at(-1)!;
    const lastInterview = requests.at(-2)!;
    if (!direct) for (const text of resumed) expect(lastInterview.history.split(text).length - 1, text).toBe(1);
    expect(lastInterview.tools.includes("read_prototype")).toBe(direct);
    for (const text of [question, explanation]) expect(lastInterview.history.includes(text)).toBe(direct);
    expect((await turn({ type: "confirmTesting", id: draft.testingId! })).phase).toBe("approval");
    const slicer = requests.at(-1)!;
    expect(writer.tools.includes("read_prototype")).toBe(!back);
    expect(slicer.tools).not.toContain("read_prototype");
    for (const { history, tools } of [writer, slicer]) {
      expect(tools).not.toContain("scout_project");
      for (const text of [opening, report]) expect(history.split(text).length - 1, text).toBe(1);
      expect(history).toContain(agreement);
      if (!back) expect(history.split("Yes, keep it.").length - 1).toBe(1);
      for (const text of [question, explanation]) expect(history).not.toContain(text);
      expect(history.includes(prototype!.artifact!)).toBe(!back);
      expect(history.includes(verdict)).toBe(!back);
    }
  });
}

test("a revised decision withdraws the old demo grant even when its history is retained", async () => {
  using p = project();
  const { provider, requests, turn } = rehearsal(p);
  const say = (text: string) => turn({ type: "say", text });
  const change = "Allow undo for one day only.";
  provider.setResponses([
    interview("prototype-logic", brief), answer(demo), interview("spec", agreement, verdict), answer(spec),
    answer({ kind: "explain", text: "We could shorten the window.", testing: [], notes: [], supersede: [] }),
    answer({ kind: "spec", text: change, testing: [], notes: [], supersede: [1] }),
    answer({ ...spec, body: change }), answer({ tickets: [{ ...tickets[0], body: change }] }),
  ]);
  await say(opening);
  const first = await say("Keep undo until expiry.");
  expect(requests.at(-1)!.tools).toContain("read_prototype");
  expect((await say("What if the window is too long?")).evidence).toEqual(first.evidence);
  const revised = await say("Replace it with a one-day window.");
  expect(revised.evidence).toEqual([]);
  const writer = requests.at(-1)!;
  expect(writer.history).toContain(change);
  expect(writer.history).not.toContain("We could shorten the window.");
  expect(writer.tools).not.toContain("read_prototype");
  const proposal = await turn({ type: "confirmTesting", id: revised.testingId! });
  expect(proposal.message).toContain(change);
  expect(proposal.message).not.toContain(verdict);
});
