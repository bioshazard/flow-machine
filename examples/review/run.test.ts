import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  contentText, createFauxCore, fauxAssistantMessage as reply, getCurrentTools, getSystemMessageText,
} from "@earendil-works/pi-ai";
import { createPi } from "../../lib/index.ts";
import { compositionId, digest, harnessId, systemPrompt } from "../../lib/runshape/core/index.ts";
import type { Trace } from "../../lib/runshape/sdk/index.ts";
import { assertCompatible, factoryDefinition } from "../orchestrator/definition.ts";
import { reviewDefinition, runReview } from "./run.ts";
import { reviewTrace } from "./trace.ts";

const input = { item: { id: 1, title: "Rename", criteria: ["Use world"] }, diff: "-hello\n+world\n" };

test("two graphs share the reviewer, then adopt a new version independently", () => {
  const delivery = factoryDefinition(), standalone = reviewDefinition();
  const original = compositionId(delivery);
  const reviewer = harnessId(delivery.bindings.review);
  expect(delivery.graph.artifact).not.toBe(standalone.graph.artifact);
  expect(harnessId(standalone.bindings.review)).toBe(reviewer);

  const updated = reviewDefinition();
  updated.bindings.review.skills = ["Check for regressions."];
  expect(harnessId(updated.bindings.review)).not.toBe(reviewer);
  expect(compositionId(updated)).not.toBe(compositionId(standalone));
  expect(compositionId(delivery)).toBe(original);
  delivery.bindings.review = updated.bindings.review;
  assertCompatible(delivery);
  expect(compositionId(delivery)).not.toBe(original);
  expect(harnessId(delivery.bindings.implement)).toBe(harnessId(factoryDefinition().bindings.implement));
});

test("the review graph routes on the evidence gate even when Pi always says approve", async () => {
  const composition = reviewDefinition("critic");
  composition.bindings.review.agents = ["Project guidance"];
  composition.bindings.review.skills = ["Check for regressions."];
  const provider = createFauxCore({});
  const events: Trace[] = [];
  const seen: string[] = [];
  provider.setResponses(["+world", "   "].map(evidence => ({ messages }) => {
    const system = messages[0], user = messages.at(-1);
    if (system?.role !== "system" || user?.role !== "user") throw new Error("Expected fresh review.");
    seen.push(getSystemMessageText(system));
    expect(getCurrentTools(messages)).toEqual([]);
    expect(JSON.parse(contentText(user.content))).toEqual(input);
    return reply(JSON.stringify({ decision: "approve", summary: "ok", checks: [{ met: true, evidence }] }));
  }));
  for (const decision of ["approve", "changes_requested"] as const) {
    const result = await runReview(input, {
      composition, emit: event => events.push(event),
      connect: async model => {
        expect(model).toBe("critic");
        return createPi(provider.getModel(), provider.streamSimple);
      },
    });
    expect(result.harness).toBe(harnessId(composition.bindings.review));
    expect(result.verdict.decision).toBe(decision);
    expect(events.filter(e => e.type === "transition").at(-1)?.to)
      .toBe(decision === "approve" ? "patch.approved" : "patch.changes_requested");
  }
  expect(seen).toEqual(Array(2).fill(systemPrompt(composition.bindings.review)));
  expect(events.filter(e => e.type === "harness.start").map(e => e.slot)).toEqual(["review", "review"]);
});

test("standalone review rejects inherited or projected context before starting a run", async () => {
  const events: Trace[] = [];
  const connect = async () => { throw new Error("Unexpected model call"); };
  for (const change of [{ context: "fork" }, { context: "session" }, { projection: ["plan"] }]) {
    const composition = reviewDefinition();
    Object.assign(composition.bindings.review, change);
    await expect(runReview(input, { composition, connect, emit: event => events.push(event) })).rejects.toThrow("context");
  }
  expect(events).toEqual([]);
});

test("a different gate, write access or invalid input fails before connecting", async () => {
  const connect = async () => { throw new Error("Unexpected model call"); };
  const write = factoryDefinition().bindings.implement.tools.find(t => t.name === "write")!;
  const limits = { ...reviewDefinition().bindings.review.limits, toolCalls: 1 };
  const manual = { name: "check", description: "Review IDs", mode: "manual", body: "Check leading zeroes." };
  for (const change of [
    { gate: digest("untrusted") }, { resources: digest("other") }, { tools: [write] }, { limits }, { skillCatalog: [manual] },
  ]) {
    const composition = reviewDefinition();
    Object.assign(composition.bindings.review, change);
    await expect(runReview(input, { composition, connect })).rejects.toThrow("contract or capability");
  }
  const composition = reviewDefinition();
  composition.limits.transitions = 1;
  await expect(runReview(input, { composition, connect })).rejects.toThrow("two transitions");
  for (const diff of ["", " ", "x\0y", "GIT binary patch", "Binary files a and b differ", "é".repeat(32_001)]) {
    await expect(runReview({ ...input, diff }, { connect })).rejects.toThrow("Invalid harness input");
  }
});

test("retained reviews independently resolve to their original releases after reopening SQLite", async () => {
  using db = new Database(":memory:");
  const provider = createFauxCore({});
  const verdict = { decision: "approve", summary: "ok", checks: [{ met: true, evidence: "+world" }] };
  provider.setResponses([reply(JSON.stringify(verdict)), reply(JSON.stringify(verdict))]);
  const results = [];
  for (const model of ["A", "B"]) {
    results.push(await runReview(input, {
      ...reviewTrace(db), composition: reviewDefinition(model),
      connect: async () => createPi(provider.getModel(), provider.streamSimple),
    }));
  }
  expect(results[0].process).not.toBe(results[1].process);
  using restored = Database.deserialize(db.serialize());
  const { registry } = reviewTrace(restored);
  for (const result of results) {
    const events: Trace[] = restored.query<{ event: string }, [string]>(
      "SELECT event FROM review_trace WHERE run=? ORDER BY id",
    ).all(result.run).map(row => JSON.parse(row.event));
    const pin = registry.resume(events[0].process as string);
    expect(pin).toMatchObject({ process: result.process, snapshot: result.snapshot, composition: result.composition });
    expect(harnessId(registry.load(pin.composition).bindings.review)).toBe(result.harness);
    expect(events[0]).toMatchObject({ ...pin, run: result.run, type: "run.start" });
    expect(events.at(-1)).toMatchObject({ type: "run.end", status: "completed" });
    expect(JSON.stringify(events)).not.toContain("world");
  }
});
