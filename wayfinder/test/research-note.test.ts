import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage as reply, fauxToolCall as call } from "@earendil-works/pi-ai";
import { backend } from "../adapters/acp.ts";
import { open, workflowModel } from "../compose.ts";
import { rehearsal } from "./continuity-fixture.ts";
import { project, spec, tickets } from "./subscriptions.ts";

test("dependent research opens only a direct prerequisite note on demand and cites its own reads", async () => {
  using p = project();
  const { provider, requests, turn } = rehearsal(p);
  const say = (text: string) => turn({ type: "say", text });
  const answer = (value: object) => reply(JSON.stringify(value));
  const terms = { id: "terms", kind: "research", title: "Paid access",
    question: "When does access expire?", blockedBy: [] };
  const tests = { id: "tests", kind: "research", title: "Test coverage",
    question: "Is the expiry boundary tested?", blockedBy: [terms.id] };
  const receipt = { id: "receipt", kind: "grilling", title: "Receipt",
    question: "What cutoff should customers see?", blockedBy: [terms.id, tests.id] };
  const detail = "The comparison uses a strict less-than sign.";
  const summary = "Access ends at expiry.";
  provider.setResponses([
    answer({ kind: "wayfinder", text: "Plan cancellation.", notes: [], testing: [] }),
    answer({ kind: "draft", text: "Review the map.", destination: "", notes: "", questions: [terms, tests, receipt], fog: [], reopen: [] }),
    reply([call("read_source", { path: "subscription.js" })], { stopReason: "toolUse" }),
    answer({ kind: "found", text: summary, markdown: detail + " [1]", citations: ["subscription.js"] }),
    reply([call("read_decision", { id: terms.id }), call("read_decision", { id: receipt.id })], { stopReason: "toolUse" }),
    reply([call("read_source", { path: "check.js" })], { stopReason: "toolUse" }),
    answer({ kind: "found", text: "The cutoff is tested.", markdown: "Expiry itself denies access. [1]", citations: ["check.js"] }),
    answer({ kind: "ask", text: receipt.question, followUp: [], notes: [] }),
  ]);
  await say("Plan cancellation.");
  const chart = await say("Yes.");
  const current = await say("/review save " + chart.map!.pending!.id);
  const [first, , before, after] = requests.slice(2);
  expect(first.tools).not.toContain("read_decision");
  expect(before.tools).toEqual(["list", "read_source", "read_decision"]);
  expect(before.history).toContain(summary);
  expect(before.history).not.toContain(detail);
  expect(after.history).toContain(detail);
  expect(after.history).toContain("subscription.js@" + p.base);
  expect(after.history).toContain("Unavailable decision.");
  const [initial, dependent] = current.map!.decisions;
  expect(JSON.stringify(requests)).not.toContain(initial.researchRef!);
  expect(dependent.citations).toEqual(["check.js@" + p.base]);
  expect(requests.at(-1)!.history).not.toContain(detail);
});

test("the operator, interviewer, spec writer and implementer can open the same cited research by ticket", async () => {
  using p = project();
  const { provider, requests, turn } = rehearsal(p);
  const say = (text: string) => turn({ type: "say", text });
  const answer = (value: object) => reply(JSON.stringify(value));
  const terms = { id: "terms", kind: "research", title: "Paid access",
    question: "Does access include the expiry instant?", blockedBy: [] };
  const receipt = { id: "receipt", kind: "grilling", title: "Receipt",
    question: "What cutoff should customers see?", blockedBy: [terms.id] };
  const text = "Paid access ends at expiry.";
  const detail = "For expiry at 30 the checks allow access at 29 and deny it at 30.";
  const markdown = "## Expiry\n\nAccess requires `now < paidUntil`. [1]\n\n" + detail + " [2]";
  const citations = ["subscription.js", "check.js"];
  provider.setResponses([
    answer({ kind: "wayfinder", text: "Plan cancellation.", notes: [], testing: [] }),
    answer({ kind: "draft", text: "Review the map.", destination: "", notes: "", questions: [terms, receipt], fog: [], reopen: [] }),
    reply(citations.map(path => call("read_source", { path })), { stopReason: "toolUse" }),
    answer({ kind: "found", text, markdown, citations }),
    reply([call("read_planning_ticket", { id: terms.id }), call("read_planning_ticket", { id: "unknown" })],
      { stopReason: "toolUse" }),
    answer({ kind: "ask", text: receipt.question, followUp: [], notes: [] }),
  ]);

  await say("Plan cancellation.");
  const chart = await say("Yes.");
  const current = await say("/review save " + chart.map!.pending!.id);
  const [before, after] = requests.slice(-2);
  expect(before.history).toContain(text);
  expect(before.history).not.toContain(detail);
  const messages = JSON.parse(after.history);
  const lookup = messages.find((m: { role: string; isError?: boolean }) => m.role === "toolResult" && !m.isError);
  const { research } = JSON.parse(lookup.content[0].text);
  expect(research).toContain(markdown);
  for (const path of citations) expect(research).toContain(path + "@" + p.base);
  expect(after.history).toContain("Unavailable planning ticket.");
  expect(JSON.stringify(current)).not.toContain(detail);
  const ref = current.map!.decisions[0].researchRef!;
  expect(ref).toBeTruthy();
  expect(after.history).not.toContain(ref);

  const acp = backend([{ id: workflowModel, name: "Workflow", images: false }], options =>
    open({ ...options, dir: p.dir, check: ["true"], executor: async () => { throw new Error("Inspection started a job."); } }));
  const signal = new AbortController().signal;
  const session = await acp.open({ id: "cancel", cwd: p.repo, resume: true, signal, emit() {} });
  async function inspect(input: string) {
    let output = "";
    await session.prompt({ input, images: [], signal, write(chunk) { output += chunk; } });
    return output;
  }
  try {
    expect(JSON.stringify(session.history)).not.toContain(detail);
    const index = await inspect("/research");
    expect(index).toContain("[Paid access]");
    expect(index).toContain("/research terms");
    expect(index).not.toContain(detail);
    expect(index).not.toContain(ref);
    const url = index.match(/<(file:[^>]+)>/)![1];
    expect(await Bun.file(fileURLToPath(url)).text()).toBe(research);
    const ticket = await inspect("/tickets decision terms");
    expect(ticket).toContain(text);
    expect(ticket).toContain("/research terms");
    expect(ticket).not.toContain(detail);
    expect(ticket).not.toContain(ref);
    for (const id of [ref, receipt.id, "unknown"]) expect(await inspect("/research " + id)).not.toContain(detail);
    const note = await inspect("/research terms");
    expect(note).toContain(research);
    expect(p.git("status", "--porcelain")).toBe("");
    expect(p.git("rev-parse", "HEAD")).toBe(p.base);
  } finally { await session.close(); }

  // The spec runs in a fresh session. Only an explicit read can recover the
  // numerical boundary from the note, including after reconnecting.
  provider.setResponses([
    answer({ kind: "answer", text: "Show the paid expiry.", notes: [], followUp: [] }),
    reply([call("read_decision", { id: terms.id }), call("read_decision", { id: receipt.id })], { stopReason: "toolUse" }),
    answer(spec),
    answer({ kind: "present", text: "Review the same tests.", notes: [], testing: [] }),
  ]);
  const decision = await say("Show the paid expiry.");
  const draft = await say("/review save " + decision.map!.pending!.id);
  expect(draft.phase).toBe("testing");
  const [writer, reading] = requests.slice(-2);
  expect(writer.tools).toContain("read_decision");
  expect(writer.history).not.toContain(detail);
  expect(reading.history).toContain(detail);
  expect(reading.history).toContain("Unavailable decision.");
  expect(reading.history).not.toContain(ref);

  const count = requests.length;
  const again = await say("Show me the tests again.");
  expect(again).toMatchObject({ phase: "testing", testingId: draft.testingId, spec: draft.spec, base: draft.base });
  expect(requests).toHaveLength(count + 1);

  provider.setResponses([
    answer({ tickets }),
    reply([call("read_decision", { id: terms.id })], { stopReason: "toolUse" }),
    answer({ kind: "question", text: "Should the receipt show the time zone?" }),
  ]);
  const plan = await turn({ type: "confirmTesting", id: draft.testingId! });
  const build = await turn({ type: "approve", revision: plan.revision!, build: true });
  expect(build.phase).toBe("decision");
  const [slicer, worker, consulted] = requests.slice(-3);
  expect(worker.tools).toContain("read_decision");
  expect(worker.history).toContain(terms.title);
  expect(worker.history).not.toContain(detail);
  expect(consulted.history).toContain(detail);
  expect(consulted.history).not.toContain(ref);
  for (const path of citations) {
    const citation = path + "@" + p.base;
    expect(slicer.history).toContain(citation);
    expect(worker.history).not.toContain(citation);
    expect(consulted.history).toContain(citation);
  }
}, 20_000);
