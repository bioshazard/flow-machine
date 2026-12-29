import { expect, test } from "bun:test";
import { fauxAssistantMessage as reply, fauxToolCall as call } from "@earendil-works/pi-ai";
import { rehearsal } from "./continuity-fixture.ts";
import { project } from "./subscriptions.ts";

test("an independent question can look up a saved answer without inheriting its conversation", async () => {
  using p = project();
  const { provider, requests, turn } = rehearsal(p);
  const say = (text: string) => turn({ type: "say", text });
  const answer = (value: object) => reply(JSON.stringify(value));
  const grill = (kind: string, text: string) => answer({ kind, text, followUp: [], notes: [] });
  const access = { id: "access", kind: "grilling", title: "Access", question: "When does access end?", blockedBy: [] };
  const receipt = { ...access, id: "receipt", title: "Receipt", question: "What should the receipt say?" };
  const finding = "Billing uses an exclusive timestamp.";
  const comment = "I considered ending access immediately, but keep the paid time.";
  const gist = "Honor prepaid access.";
  const detail = "Access ends at 00:00 UTC on the renewal date.";
  provider.setResponses([
    answer({ kind: "wayfinder", text: "Plan cancellation.", notes: [], testing: [] }),
    answer({ kind: "draft", text: "Review the map.", destination: "", notes: "", questions: [access, receipt], fog: [], reopen: [] }),
    reply(call("scout_project", { question: "How is expiry stored?" }), { stopReason: "toolUse" }),
    answer({ kind: "found", unresolved: [], text: finding }),
    grill("ask", "Keep all paid time?"),
    grill("answer", gist + "\n" + detail),
    reply([call("read_planning_ticket", { id: access.id }), call("read_planning_ticket", { id: receipt.id })],
      { stopReason: "toolUse" }),
    grill("ask", "Include the exact cutoff?"),
    grill("answer", "Print the cutoff in UTC."),
  ]);

  await say("Map cancellation.");
  const chart = await say("Yes.");
  await say("/review save " + chart.map!.pending!.id);
  expect(requests.at(-2)!.tools).not.toContain("read_planning_ticket"); // The scout has its own tools.
  const proposal = await say(comment);
  expect(requests.at(-1)!.history).toContain(finding);
  await say("/review save " + proposal.map!.pending!.id);
  const [before, after] = requests.slice(-2);
  expect(before.tools).toContain("read_planning_ticket");
  expect(before.history).toContain(gist);
  expect(before.history).not.toContain(access.question);
  expect(before.history).not.toContain(detail);
  expect(after.history).toContain(access.question);
  expect(after.history).toContain(detail);
  expect(after.history).toContain("Unavailable planning ticket.");
  await say("Yes, show it in UTC.");
  const continued = requests.at(-1)!.history;
  expect(continued.split(detail)).toHaveLength(2);
  for (const history of [before.history, after.history, continued]) {
    for (const text of [finding, comment, "Keep all paid time?"]) expect(history).not.toContain(text);
  }
});
