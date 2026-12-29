import { expect, test } from "bun:test";
import { mergeNotes, type Note } from "./documents.ts";

const term: Note = { kind: "term", context: "", title: "Cancellation", body: "A request to stop renewal." };

test("later answers refine the same proposal without changing other contexts or decisions", () => {
  const local = { ...term, context: "billing" };
  const decision = { ...term, kind: "adr" } as const;
  const change = { ...term, title: "cancellation", body: "A scheduled end to renewal.\n_Avoid_: Termination" };
  const current = [term, local, decision];
  expect(mergeNotes(current, [change])).toEqual([change, local, decision]);
  expect(current[0]).toBe(term);
});

test("one proposal names one document entry in a project-relative context", () => {
  for (const context of ["/etc", "..", ".git", "a/../b", "./billing", "billing/", "a\\b", "C:/billing", "a//b"]) {
    expect(() => mergeNotes([], [{ ...term, context }])).toThrow(/context/);
  }
  for (const invalid of [{ title: "   " }, { title: "A\nB" }, { body: " " }, { body: "One.\n**Second**:\nTwo." }]) {
    expect(() => mergeNotes([], [{ ...term, ...invalid }])).toThrow();
  }
});
