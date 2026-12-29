import { expect, test } from "bun:test";
import {
  createFauxCore, fauxAssistantMessage as reply, fauxToolCall,
} from "@earendil-works/pi-ai";
import { createPi } from "../../lib/index.ts";
import { piExecutor } from "../adapters/pi.ts";
import { rehearsal } from "./continuity-fixture.ts";
import { open } from "../compose.ts";
import { project, spec, tickets } from "./subscriptions.ts";

const answer = (data: object) => reply(JSON.stringify(data));
const interview = (kind: string, text: string) => answer({ kind, text, notes: [], testing: [] });
const opening = "Plan self-service cancellation with immediate loss of access.";
const correction = "Actually keep access until the end of the paid period.";
const report = "The paidUntil boundary is exclusive.";
const occurrences = (history: string, text: string) => history.split(text).length - 1;

for (const projected of [false, true]) {
  test((projected ? "projected" : "continuous") + " planning keeps its policy through reconnect and plan approval", async () => {
    using p = project();
    const { provider, requests, turn } = rehearsal(p, projected);
    provider.setResponses([
      reply(fauxToolCall("scout_project", { question: "How is access checked?" }), { stopReason: "toolUse" }),
      reply(fauxToolCall("read", { path: "subscription.js" }), { stopReason: "toolUse" }),
      answer({ kind: "found", unresolved: [], text: report }), interview("question", "What about paid time?"),
      interview("spec", "Allow cancellation and undo until expiry."), answer(spec), answer({ tickets }),
    ]);
    expect((await turn({ type: "say", text: opening })).phase).toBe("question");
    const draft = await turn({ type: "say", text: correction });
    expect(draft.phase).toBe("testing");
    const proposal = await turn({ type: "confirmTesting", id: draft.testingId! });
    expect(proposal).toMatchObject({ phase: "approval", tickets });
    const planned = await turn({ type: "approve", revision: proposal.revision!, build: false });
    expect(planned.phase).toBe("planned");
    expect(JSON.stringify(planned)).not.toContain(report);
    expect(requests).toHaveLength(7);
    const [first, , scout, , followUp, writer, slicer] = requests;
    expect(first.tools).toContain("scout_project");
    expect(scout.history).not.toContain(opening);
    const source = "now < s.paidUntil";
    expect(scout.history).toContain(source);
    expect(writer.prompt).toContain("name: to-spec");
    expect(slicer.prompt).toContain("name: to-tickets");
    expect(slicer.prompt).not.toContain("name: to-spec");
    for (const { tools } of [writer, slicer]) expect(tools).not.toContain("scout_project");
    for (const { history } of [followUp, writer, slicer]) {
      expect(history).not.toContain(source);
      expect(occurrences(history, report)).toBe(projected ? 0 : 1);
      for (const text of [opening, correction]) expect(occurrences(history, text)).toBe(1);
    }
    expect(occurrences(slicer.history, spec.title)).toBe(1);
  });
}

test("revising tests and tickets after explanations keeps the scout's finding and only the settled changes", async () => {
  using p = project();
  const { provider, requests, turn } = rehearsal(p);
  const say = (text: string) => turn({ type: "say", text });
  const question = "What if billing keeps charging?";
  const explanation = "We could check the billing API or inspect invoices.";
  const decision = "Use the former.";
  const agreement = "Cover cancellation and undo with a billing API check.";
  const billing = { seam: "Billing API", catches: "Renewal after cancellation.", misses: "Button wording." };
  const revised = { ...spec, testing: [...spec.testing, billing] };
  const together = "Could these ship together?";
  const advice = "We could merge both tickets into one.";
  const merge = "Combine cancellation and undo into a single ticket.";
  const combined = [{ ...tickets[0], title: revised.title, body: revised.body }];
  provider.setResponses([
    reply(fauxToolCall("scout_project", { question: "How is access checked?" }), { stopReason: "toolUse" }),
    answer({ kind: "found", unresolved: [], text: report }), interview("spec", "Cancel and undo."), answer(spec),
    interview("explain", explanation), interview("spec", agreement), answer(revised), answer({ tickets }),
    interview("explain", advice), interview("reslice", merge), answer({ tickets: combined }),
  ]);
  const draft = await say("Plan cancellation and undo.");
  expect((await say(question)).testingId).toBe(draft.testingId);
  const edit = await say(decision);
  const [followUp, writer] = requests.slice(-2);
  await expect(turn({ type: "confirmTesting", id: draft.testingId! })).rejects.toThrow("Stale testing");
  const proposal = await turn({ type: "confirmTesting", id: edit.testingId! });
  const slicer = requests.at(-1)!;
  expect(slicer.history).toContain(billing.catches);
  expect((await say(together)).revision).toBe(proposal.revision);
  const merged = await say("Do that.");
  const [revision, reslicer] = requests.slice(-2);
  expect(reslicer.history).toContain(tickets[1].title);
  expect(merged).toMatchObject({ phase: "approval", spec: revised, tickets: combined });
  await expect(turn({ type: "approve", revision: proposal.revision!, build: false })).rejects.toThrow("Stale approval");

  for (const text of [report, question, explanation, decision]) expect(occurrences(followUp.history, text), text).toBe(1);
  for (const { history } of [writer, slicer, revision, reslicer]) {
    for (const text of [report, decision]) expect(occurrences(history, text), text).toBe(1);
    expect(history).toContain(agreement);
    for (const text of [question, explanation]) expect(history).not.toContain(text);
  }
  for (const text of [together, advice]) {
    expect(revision.history).toContain(text);
    expect(reslicer.history).not.toContain(text);
  }
  for (const text of ["Do that.", merge]) expect(occurrences(reslicer.history, text), text).toBe(1);
});

test("a spec writer without a transcript forces the full ticket input on the next Pi call", async () => {
  using p = project();
  const provider = createFauxCore({ models: [{ id: "faux-1", reasoning: true }] });
  provider.setResponses([interview("spec", "Cancel and undo."), answer({ tickets })]);
  const seen: string[] = [];
  const pi = piExecutor(p.repo, async () => createPi(provider.getModel(), (model, context, options) => {
    seen.push(JSON.stringify(context.messages.at(-1)));
    return provider.streamSimple(model, context, options);
  }));
  const app = open({ repo: p.repo, dir: p.dir, id: "mixed", check: ["true"],
    executor: async (...args) => args[0].slot === "spec" ? spec : pi(...args) });
  try {
    const draft = await app.turn({ type: "say", text: opening });
    await app.turn({ type: "confirmTesting", id: draft.testingId! });
    expect(seen[1]).toContain(spec.title);
    expect(seen[1]).toContain(opening);
  } finally { app.close(); pi.close(); }
});

test("retry starts from accepted planning turns, excluding failed results and temporary explanations", async () => {
  using p = project();
  const { provider, requests, turn } = rehearsal(p);
  provider.setResponses([
    interview("spec", "Cancel and undo."), answer({ title: "Invalid draft" }), answer(spec),
    interview("explain", "Temporary explanation."),
    answer({ tickets: [{ ...tickets[0], title: "Invalid ticket", dependsOn: ["missing"] }] }), answer({ tickets }),
  ]);
  await expect(turn({ type: "say", text: opening })).rejects.toThrow("schema");
  const draft = await turn({ type: "resume" });
  const explained = await turn({ type: "say", text: "Why that check?" });
  expect(explained.testingId).toBe(draft.testingId);
  await expect(turn({ type: "confirmTesting", id: draft.testingId! })).rejects.toThrow("missing ticket");
  expect((await turn({ type: "resume" })).phase).toBe("approval");
  const retry = requests.at(-1)!.history;
  for (const text of [opening, "Cancel and undo.", spec.title]) expect(occurrences(retry, text)).toBe(1);
  for (const text of ["Invalid draft", "Why that check?", "Temporary explanation.", "Invalid ticket"]) {
    expect(retry).not.toContain(text);
  }
});
