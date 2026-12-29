import { expect, test } from "bun:test";
import { compile } from "@earendil-works/pi-schema";
import { digest } from "../../lib/runshape/core/index.ts";
import { inputs } from "../domain/contracts.ts";
import { verifyCandidate } from "./benchmark.ts";
import { replayFixture } from "./replay-fixture.ts";

test("the same approval covers both jobs and B starts from a verified reference A", async () => {
  using a = replayFixture("A");
  using b = replayFixture("B");
  const tickets = [a.job.ticket, b.job.ticket];
  expect(tickets.map(t => [t.id, t.dependsOn])).toEqual([["A", []], ["B", ["A"]]]);
  expect(b.job.spec).toEqual(a.job.spec);
  const revision = digest({ spec: a.job.spec, tickets });
  for (const p of [a, b]) {
    expect(compile(inputs.implement).check(p.job)).toBe(true);
    expect(p.job.approved).toEqual({ build: true, revision });
    expect(p.job.parent).toBe(p.base);
    expect(p.git("rev-parse", "HEAD")).toBe(p.base);
    expect(p.git("status", "--porcelain")).toBe("");
  }
  await verifyCandidate(b.repo, a.base, b.base, false);
});

test("each replay creates a fresh checkout with identical Git metadata and job input", () => {
  for (const id of ["A", "B"] as const) {
    using first = replayFixture(id);
    const expected = structuredClone(first.job);
    first.job.spec.body = "Changed in one run";
    first.job.ticket.title = "Changed";
    using next = replayFixture(id);
    expect(next.repo).not.toBe(first.repo);
    expect(next.job).toEqual(expected);
    // Git versions differ in how they spell the zero UTC offset.
    const dates = next.git("log", "-1", "--format=%aI %cI").replaceAll("+00:00", "Z");
    expect(dates).toBe("2025-01-01T00:00:00Z 2025-01-01T00:00:00Z");
  }
});
