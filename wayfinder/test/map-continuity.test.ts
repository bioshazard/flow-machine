import { expect, test } from "bun:test";
import { fauxAssistantMessage as reply, fauxToolCall } from "@earendil-works/pi-ai";
import { rehearsal } from "./continuity-fixture.ts";
import { project, spec } from "./subscriptions.ts";

const answer = (value: object) => reply(JSON.stringify(value));
const scout = (text: string) => [
  reply(fauxToolCall("scout_project", { question: "How does billing work today?" }), { stopReason: "toolUse" }),
  answer({ kind: "found", unresolved: [], text }),
];
const access = { id: "access", kind: "grilling", title: "Access", question: "Keep access?", blockedBy: [] };
const undo = { ...access, id: "undo", title: "Undo", question: "Allow undo?" };
const opening = "Map self-service cancellation.";
const route = answer({ kind: "wayfinder", text: "Plan cancellation.", notes: [], testing: [] });
const chart = { kind: "draft", text: "Review the map.", destination: "", notes: "", questions: [access, undo], fog: [], reopen: [] };
const clarify = answer({ ...chart, kind: "clarify", text: "Include trials?", questions: [] });
const grill = (kind: string, text: string) => answer({ kind, text, followUp: [], notes: [] });
const surveyReport = "Trials use a separate clock.";
const grillReport = "Paid time excludes the last midnight.";

function once(history: string, ...texts: string[]) {
  for (const text of texts) expect(history.split(text).length - 1, text).toBe(1);
}

for (const projected of [false, true]) {
  const mode = projected ? "projected" : "continuous";
  test(mode + " map isolates the survey, each question and the spec across restarts", async () => {
    using p = project();
    const { provider, requests, turn } = rehearsal(p, projected);
    const say = (text: string) => turn({ type: "say", text });
    const latest = () => requests.at(-1)!.history;
    provider.setResponses([
      route, ...scout(surveyReport), clarify,
      answer({ ...chart, text: "Rejected chart", questions: [access, access] }), answer(chart),
      ...scout(grillReport), grill("ask", "When should access stop?"),
      grill("pause", "Waiting for billing."), grill("answer", "Forfeit remaining time."),
      answer({ kind: "explain", text: "Immediate loss is a proposal." }),
      grill("answer", "Keep paid time."), grill("ask", "When can they undo?"),
      grill("answer", "Allow undo until expiry."), answer(spec),
    ]);
    await say(opening);
    await say("Web customers only.");
    const draft = await say("Include free trials.");
    expect(latest()).toContain("unique ID");
    once(latest(), opening, "Web customers only.", "Include trials?", "Include free trials.");
    expect(latest().includes(surveyReport)).toBe(!projected);
    expect(latest()).not.toContain("Rejected chart");
    expect(JSON.stringify(draft)).not.toContain(surveyReport);

    const first = await say("/review save " + draft.map!.pending!.id);
    expect(JSON.stringify(first)).not.toContain(grillReport);
    expect((await say("/next Access")).message).toBe(first.message);
    const pause = await say("Stop for the meeting.");
    expect(await turn({ type: "resume" })).toEqual(pause);
    const discarded = await say("Maybe cancel immediately.");
    await say("Is that final?");
    expect(latest()).not.toContain(grillReport);
    await say("/review discard " + discarded.map!.pending!.id);
    const proposal = await say("Keep their access.");
    once(latest(), "When should access stop?", "Stop for the meeting.", "Waiting for billing.",
      "Maybe cancel immediately.", "Draft discarded.", "Keep their access.");
    expect(latest().includes(grillReport)).toBe(!projected);
    for (const text of [surveyReport, "Include free trials.", "Forfeit remaining time.", "Is that final?", "Immediate loss is a proposal."]) {
      expect(latest()).not.toContain(text);
    }

    await say("/review save " + proposal.map!.pending!.id);
    const second = latest();
    const final = await say("Yes, until expiry.");
    expect((await say("/review save " + final.map!.pending!.id)).phase).toBe("testing");
    once(latest(), "Keep paid time.", "Allow undo until expiry.");
    for (const history of [second, latest()]) {
      for (const text of [surveyReport, grillReport, "Waiting for billing.", "Maybe cancel immediately."]) expect(history).not.toContain(text);
    }
  });

  test(mode + " /back restores the interview with corrections and no survey evidence", async () => {
    using p = project();
    const { provider, requests, turn } = rehearsal(p, projected);
    const say = (text: string) => turn({ type: "say", text });
    const parentReport = "Billing stores a renewal flag.";
    provider.setResponses([
      ...scout(parentReport), route, ...scout(surveyReport), clarify,
      answer({ kind: "question", text: "Keep paid time?", testing: [], notes: [] }),
    ]);
    await say(opening);
    await say("Exclude annual plans.");
    expect(requests.at(-1)!.history).not.toContain(parentReport);
    const back = await turn({ type: "back" });
    await say("Continue without a map.");
    const history = requests.at(-1)!.history;
    once(history, opening, "Exclude annual plans.", back.message, "Continue without a map.");
    expect(history.includes(parentReport)).toBe(!projected);
    for (const text of [surveyReport, "Include trials?"]) expect(history).not.toContain(text);
  });
}

test("a final answer reconciles old uncertainties before the spec inherits the decisions", async () => {
  using p = project();
  const { provider, requests, turn } = rehearsal(p);
  const say = (text: string) => turn({ type: "say", text });
  const save = (id: string) => say("/review save " + id);
  const fog = ["When does access end?"];
  const agreement = "Keep access until the end of the paid period.";
  const cleared = { ...chart, text: "The access decision settles the timing.", questions: [] };
  provider.setResponses([
    route, answer({ ...chart, questions: [access], fog }), grill("ask", access.question),
    grill("answer", agreement),
    answer({ ...cleared, questions: [{ ...undo, kind: "task", title: "Write the spec" }] }),
    answer(cleared), answer(spec),
  ]);
  await say(opening);
  await save((await say("Yes.")).map!.pending!.id);
  const proposed = await say("Yes, until the end of the paid period.");
  expect(proposed.message).toContain("remaining topics");
  const review = await save(proposed.map!.pending!.id);
  expect(review.map!.fog).toEqual(fog);
  expect(review.map!.decisions[0].text).toBe(agreement);
  expect(review.message).toContain("Removed from unresolved topics");
  expect(requests.at(-1)!.history).toContain("Write the spec must unblock a decision.");
  expect(review.spec).toBeUndefined();
  const result = await save(review.map!.pending!.id);
  expect(result.phase).toBe("testing");
  expect(result.map!.fog).toEqual([]);
  expect(result.approved).toBeUndefined();
  expect(requests.at(-1)!.history).toContain(agreement);
  expect(requests.at(-1)!.history).not.toContain("Write the spec must unblock");
});

test("a replan carries the resolved request without the prior question's conversation", async () => {
  using p = project();
  const { provider, requests, turn } = rehearsal(p);
  const say = (text: string) => turn({ type: "say", text });
  const change = "Apply the web policy to annual plans too.";
  provider.setResponses([
    route, answer(chart), ...scout(grillReport), grill("ask", "Keep the paid time?"),
    ...scout(surveyReport), grill("ask", "What about downloads?"),
    grill("ask", "Does this also apply to annual plans?"), grill("replan", change), clarify,
  ]);
  await say(opening);
  const draft = await say("Yes, for web customers.");
  await say("/review save " + draft.map!.pending!.id);
  await say("/next Undo");
  expect(requests.at(-1)!.history).not.toContain(grillReport);
  await say("Leave downloads alone.");
  once(requests.at(-1)!.history, surveyReport);
  await say("Apply it there too.");
  const history = requests.at(-1)!.history;
  once(history, change, "Apply it there too.");
  for (const text of [grillReport, surveyReport, "What about downloads?", "Leave downloads alone."]) expect(history).not.toContain(text);
  expect(requests.at(-1)!.tools).toContain("read_planning_ticket");
});

test("a demo requested during grilling stays on the same question through retries and /back", async () => {
  using p = project();
  const { provider, requests, turn } = rehearsal(p);
  const say = (text: string) => turn({ type: "say", text });
  const demo = {
    title: "Undo", question: undo.question, actions: ["Undo"],
    states: ["Cancelled", "Renewing"].map(name => ({ name, fields: [{ label: "Renewal", value: name }] })),
    transitions: [{ from: "Cancelled", action: "Undo", to: "Renewing", feedback: "Renewal restored." }],
    scenarios: [{ title: "Undo", description: "Restore renewal.", steps: ["Undo"] }],
  };
  const newReport = "Undo keeps billing dates.";
  provider.setResponses([
    route, answer({ ...chart, questions: [undo] }), grill("ask", undo.question),
    grill("prototype-logic", "Show how undo restores renewal."),
    answer(demo), ...scout(grillReport), grill("ask", "Renew now?"), grill("ask", "Or wait?"),
    answer({ title: "Broken demo" }), answer(demo), ...scout(newReport), grill("ask", "Keep this example?"),
    grill("prototype-logic", "Try undo after midnight."), answer({ ...demo, title: "Late undo" }),
  ]);
  await say(opening);
  const draft = await say("Yes.");
  await say("/review save " + draft.map!.pending!.id);
  const first = await say("Can I try undo before we answer any more questions?");
  expect(first.map).toMatchObject({ active: undo.id, questions: [undo], decisions: [] });
  expect(first.prototype?.brief).toBe("Show how undo restores renewal.");
  expect((await turn({ type: "resume" })).prototype).toEqual(first.prototype);
  await say("Show the cutoff.");
  await say("Try it tomorrow.");
  once(requests.at(-1)!.history, grillReport, "Show the cutoff.", "Renew now?", "Try it tomorrow.");

  p.git("commit", "--allow-empty", "-m", "Move the project base");
  await expect(turn({ type: "resume" })).rejects.toThrow("schema");
  const second = await turn({ type: "resume" });
  expect(second.prototype!.artifact).not.toBe(first.prototype!.artifact);
  await say("Try the new version.");
  const feedback = requests.at(-1)!.history;
  once(feedback, newReport, second.prototype!.artifact!);
  for (const text of [grillReport, first.prototype!.artifact!, "Show the cutoff."]) expect(feedback).not.toContain(text);

  const replacement = await say("Show me the next day.");
  expect(replacement.map!.conversation).toEqual([]);
  expect(replacement.prototype!.brief).toBe("Try undo after midnight.");
  expect(replacement.prototype!.artifact).not.toBe(second.prototype!.artifact);
  provider.setResponses([
    reply(fauxToolCall("read_prototype", { artifact: second.prototype!.artifact! }), { stopReason: "toolUse" }),
    grill("ask", "Keep the later cutoff?"), grill("answer", "Keep the paid time."),
  ]);
  await say("Can I still undo?");
  const fresh = requests.at(-2)!;
  once(fresh.history, replacement.prototype!.artifact!, "Can I still undo?");
  for (const text of [newReport, second.prototype!.artifact!, "Try the new version.", "Show me the next day."]) {
    expect(fresh.history).not.toContain(text);
  }
  expect(requests.at(-1)!.history).toContain("Unavailable prototype source.");
  const back = await turn({ type: "back" });
  expect(back.map).toMatchObject({ active: undo.id, questions: [undo], decisions: [] });
  expect(back.prototype).toBeUndefined();
  await say("Decide without the example.");
  const plain = requests.at(-1)!;
  expect(plain.tools).not.toContain("read_prototype");
  for (const text of [newReport, second.prototype!.artifact!, "Try the new version.", replacement.prototype!.artifact!, "Can I still undo?"]) {
    expect(plain.history).not.toContain(text);
  }
});
