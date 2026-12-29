import { expect, test } from "bun:test";
import { researchPool } from "../application/research.ts";
import { accept, validateResearch, type Planning, type Question } from "../domain/planning.ts";

function chart(...sources: string[]): Planning {
  const questions: Question[] = sources.map(id => ({
    id, title: id, kind: "research", question: "What does " + id + " require?", blockedBy: [],
  }));
  questions.push({ id: "access", title: "Access", kind: "grilling", question: "Keep paid access?", blockedBy: sources });
  return { destination: "Plan cancellation.", questions, notes: "", fog: [], decisions: [], conversation: [], revision: 1, serial: 1 };
}

const objects = { put: () => "note", get: () => { throw new Error("Unexpected handoff"); } };

function found(id: string) {
  return { kind: "found" as const, text: "Checked " + id, markdown: "Checked [1]", citations: [id + ".md"] };
}

test("simultaneous worker completions keep a stable total until the queue drains", async () => {
  const counts: number[][] = [];
  const pool = researchPool(objects, undefined, undefined, (left, done) => counts.push([left, done]));
  const turn = pool.forTurn(async job => found(job.question.id));
  turn.start(chart("a", "b", "c", "d"));
  while (pool.busy) await turn.wait();
  turn.start(chart("e"));
  await turn.wait();
  expect(counts).toEqual([[4, 0], [3, 1], [2, 2], [1, 3], [0, 4], [1, 0], [0, 1]]);
});

test("a saved edit invalidates a completed lookup under the same ID and preserves unrelated evidence", async () => {
  const initial = chart("terms", "notice");
  const pool = researchPool(objects);
  const first = pool.forTurn(async job => found(job.question.id));
  first.start(initial);
  while (pool.busy) await first.wait();

  const changed = { ...initial.questions[0], question: "What do annual terms require?" };
  const revised = accept(initial, { type: "chart", chart: { kind: "draft", text: "Check annual terms.",
    notes: "", destination: "", fog: [], questions: [changed], reopen: [] } });
  const current = pool.collect(revised);
  expect(current.decisions).toMatchObject([{ id: "notice", citations: ["notice.md"] }]);

  const retry = pool.forTurn(async job => {
    expect(job.question).toEqual(changed);
    return found("annual");
  });
  retry.start(current);
  await retry.wait();
  const saved = retry.collect(current);
  expect(saved.decisions).toMatchObject([{ id: "notice" }, { id: "terms", citations: ["annual.md"] }]);
  expect(JSON.stringify(saved)).not.toContain("terms.md");
});

test("the reader is pinned to direct notes and a replacement with identical summary retires the result", async () => {
  const map = chart("terms", "notice", "billing");
  map.questions[2].blockedBy = ["terms"];
  map.decisions = ["terms", "notice"].map(id => ({
    id, title: id, kind: "answer", text: "Checked " + id, citations: [id + ".md"], researchRef: id + "-private",
  }));
  const reads: string[] = [];
  const pool = researchPool({ ...objects, get(ref) { reads.push(ref); return ref === "terms-private" ? "Original." : "Revised."; } });
  const turn = pool.forTurn(async (job, _, read) => {
    expect(JSON.stringify(job)).not.toContain("private");
    await expect(read!("notice")).rejects.toThrow("No settled decision");
    await expect(read!("terms-private")).rejects.toThrow("No settled decision");
    expect(reads).toEqual([]);
    expect((await read!("terms")).research).toBe("Original.");
    return found("billing");
  });
  turn.start(map);
  map.decisions[0].researchRef = "revised";
  await turn.wait();
  await turn.wait(); // Surface any failed worker assertions before retiring the task.
  expect(reads).toEqual(["terms-private"]);
  expect(turn.collect(map)).toBe(map);
  const retry = pool.forTurn(async (_, __, read) => {
    expect((await read!("terms")).research).toBe("Revised.");
    return found("billing");
  });
  retry.start(map);
  await retry.wait();
  expect(retry.collect(map).decisions.at(-1)?.id).toBe("billing");
});

test("a late result cannot overwrite a replacement when the question is unchanged but its scope changes", async () => {
  const initial = chart("terms");
  const pool = researchPool(objects);
  const release = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const first = pool.forTurn(async (_, signal) => {
    signals.push(signal);
    await release.promise; // Ignore cancellation and return late.
    return { kind: "blocked", text: "Old agreement missing.", markdown: "", citations: [] };
  });
  try {
    first.start(initial);
    const revised = accept(initial, { type: "chart", chart: { kind: "draft", text: "Narrow scope.",
      notes: "Web subscriptions only.", destination: "", fog: [], questions: [], reopen: [] } });
    const current = pool.collect(revised);
    expect(signals[0].aborted).toBe(true);
    const replacement = pool.forTurn(async job => {
      expect(job.notes).toBe(revised.notes);
      return found("web");
    });
    replacement.start(current);
    await replacement.wait();
    release.resolve();
    while (pool.busy) await replacement.wait();
    const saved = pool.collect(current);
    expect(saved.decisions).toMatchObject([{ id: "terms", citations: ["web.md"] }]);
    expect(saved.waiting).toEqual([]);
  } finally {
    release.resolve();
    await pool.cancel();
  }
});

test("research runs two at a time and refills each vacancy while the first lookup remains busy", async () => {
  const ids = ["terms", "notice", "billing", "renewal"];
  const map = chart(...ids);
  const gates = new Map(ids.map(id => [id, Promise.withResolvers<void>()]));
  const pool = researchPool(objects);
  const active = new Set<string>();
  const started: string[] = [];
  const turn = pool.forTurn(async ({ question: { id } }) => {
    started.push(id);
    active.add(id);
    await gates.get(id)!.promise;
    active.delete(id);
    return found(id);
  });
  try {
    turn.start(map);
    expect([...active]).toEqual(["terms", "notice"]);
    gates.get("notice")!.resolve();
    await turn.wait();
    expect([...active]).toEqual(["terms", "billing"]);
    gates.get("billing")!.resolve();
    await turn.wait();
    expect([...active]).toEqual(["terms", "renewal"]);
    gates.get("terms")!.resolve();
    gates.get("renewal")!.resolve();
    while (pool.busy) await turn.wait();
    expect(started).toEqual(ids);
    expect(turn.collect(map).decisions).toHaveLength(ids.length);
  } finally {
    for (const gate of gates.values()) gate.resolve();
    await pool.cancel();
  }
});

test("notes must cite the verified source list and a blocked lookup cannot attach a note", () => {
  const answer = found("terms");
  for (const markdown of ["", "[1]", "[1].", "Missing citation.", "Wrong index [2].", "Extra claim [1] [2].", "Read items[1]."]) {
    expect(() => validateResearch({ ...answer, markdown })).toThrow();
  }
  expect(() => validateResearch({ ...answer, citations: ["a", "b"] })).toThrow();
  expect(() => validateResearch({ ...answer, kind: "blocked", citations: [] })).toThrow();
});

test("array indexes in a note do not supply or invalidate numbered citations", () => {
  const answer = { ...found("terms"), markdown: "Compare items[0] with items[2]. [1]" };
  expect(() => validateResearch(answer)).not.toThrow();
  expect(() => validateResearch({ ...answer, citations: ["a", "b"] })).toThrow();
  expect(() => validateResearch({ ...answer, kind: "handoff", markdown: answer.markdown + "[2]", citations: ["a", "b"] })).not.toThrow();
});

test("numbered examples inside inline or fenced code stay out of the source list", () => {
  for (const code of ["`[1]`", "```js\nconst ids = [1];\n```", "~~~\n[1]\n~~~"]) {
    const report = { ...found("terms"), markdown: "The example returns one ID.\n" + code };
    expect(() => validateResearch(report)).toThrow("Cite each source");
    expect(() => validateResearch({ ...report, markdown: report.markdown + "\nSee the result [1]." })).not.toThrow();
  }
});
