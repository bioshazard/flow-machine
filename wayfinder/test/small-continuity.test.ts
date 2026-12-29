import { expect, test } from "bun:test";
import {
  contentText, fauxAssistantMessage as reply, fauxToolCall, type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import { rehearsal } from "./continuity-fixture.ts";
import { project, testing } from "./subscriptions.ts";

const answer = (data: object) => reply(JSON.stringify(data));
const opening = "Billing wants customers to stop their own renewals.";
const report = "The paidUntil comparison is exclusive.";
const question = "Did this change my test account?";
const explanation = "The demo does not connect to billing.";
const decision = "Keep that behavior. The customer must still be able to sign in.";
const verdict = "Keep paid access after cancellation.";
const demo = {
  title: "Stop renewal", question: "What happens after cancellation?", actions: ["Cancel"],
  states: ["Renewing", "Cancelled"].map(name => ({ name, fields: [{ label: "Renewal", value: name }] })),
  transitions: [{ from: "Renewing", action: "Cancel", to: "Cancelled", feedback: "Access continues until expiry." }],
  scenarios: [{ title: "Cancel", description: "Stop the next renewal.", steps: ["Cancel"] }],
};

// Either review can arrive first. An advisory prompts a separate correction worker.
const review: FauxResponseFactory = ({ messages }) => {
  const last = messages.at(-1);
  if (last?.role !== "user") throw new Error("Expected a review request");
  return "standards" in JSON.parse(contentText(last.content))
    ? answer({ findings: [], observations: ["Consider a shared predicate."], summary: "No written rules." })
    : answer({ findings: [], question: "", summary: "Cancellation preserves access." });
};

for (const [kind, planning, prototype] of [
  ["small", "continuous"], ["small", "projected"], ["ticket", "continuous"], ["small", "continuous", true],
] as const) {
  test(`${planning} ${kind} build after ${prototype ? "a prototype, " : ""}plan-only and restart isolates interview context`, async () => {
    using p = project();
    const check = [process.execPath, "check.js"];
    const { provider, requests, turn } = rehearsal(p, planning === "projected", check);
    const before = p.git("show", "HEAD:subscription.js");
    const after = before + "\nexport const cancel = s => ({ ...s, renew: false });";
    provider.setResponses([
      reply(fauxToolCall("scout_project", { question: "How is paid access checked?" }), { stopReason: "toolUse" }),
      answer({ kind: "found", unresolved: [], text: report }),
      ...(prototype ? [
        answer({ kind: "prototype-logic", text: demo.question, testing: [], notes: [] }),
        answer(demo), answer({ kind: "question", text: explanation, verdict: "", testing: [], notes: [] }),
      ] : []),
      answer({ kind, text: "Export cancel to stop renewal and preserve paid access.", testing, notes: [],
        verdict: prototype ? verdict : undefined }),
      reply(fauxToolCall("edit", { path: "subscription.js", before, after }), { stopReason: "toolUse" }),
      answer({ kind: "candidate", text: "Cancellation added." }),
      review, review, answer({ kind: "unchanged", text: "Renewal and access follow separate rules." }),
    ]);
    const say = (text: string) => turn({ type: "say", text });
    let proposal = await say(opening);
    if (prototype) {
      expect(proposal.phase).toBe("prototype");
      expect((await say(question)).message).toBe(explanation);
      proposal = await say(decision);
    }
    expect(proposal.phase).toBe("approval");
    const beforeApproval = requests.length;
    const approve = { type: "approve", revision: proposal.revision! } as const;
    const plan = await turn({ ...approve, build: false });
    expect(plan.phase).toBe("planned");
    expect(JSON.stringify(plan)).not.toContain(report);
    expect(requests).toHaveLength(beforeApproval);
    const done = await turn({ ...approve, build: true });
    expect(done.phase).toBe("delivered");
    expect(p.git("show", done.head + ":subscription.js")).toBe(after);
    const [worker, ...followups] = requests.slice(beforeApproval).filter(r => r.start);
    expect(requests[0].tools).toContain("scout_project");
    expect(worker.tools).toContain("edit");
    expect(worker.tools).not.toContain("scout_project");
    expect(worker.history).toContain(approve.revision);
    expect(worker.history.split(opening).length - 1).toBe(kind === "small" ? 1 : 0);
    expect(worker.history.split(report).length - 1).toBe(kind === "small" && planning === "continuous" ? 1 : 0);
    if (prototype) {
      expect(worker.tools).toContain("read_prototype");
      expect(worker.history).toContain(proposal.evidence![0].artifact);
      expect(worker.history.split(verdict)).toHaveLength(2);
      expect(worker.history.split(decision)).toHaveLength(2);
      for (const text of [question, explanation]) expect(worker.history).not.toContain(text);
    }
    expect(followups).toHaveLength(3);
    expect(followups.at(-1)!.tools).toContain("edit");
    for (const { history } of followups) {
      expect(history).not.toContain(report);
      expect(history).not.toContain(opening);
      expect(history).not.toContain(decision);
    }
  }, 20_000);
}
