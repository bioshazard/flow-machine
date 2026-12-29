import { expect, test } from "bun:test";
import { summarize } from "./delivery-cost.ts";

const attempt = {
  name: "paired", workload: "task", model: "model", graph: "graph", composition: "release",
  input: 10, cacheRead: 3, cacheWrite: 2, output: 1, tokens: 16, verified: true,
};

function lines(...rows: object[]) {
  return rows.map(row => JSON.stringify(row)).join("\n") + "\n";
}

test("charge failed attempts and rework once across all verified deliveries", () => {
  const failure = { ...attempt, verified: false, redGreen: true, input: 21, tokens: 27,
    runs: [{ slot: "implement", tokens: 12 }, { slot: "review", tokens: 5 }, { slot: "implement", tokens: 10 }] };
  const groups = summarize(lines(attempt, failure, { ...attempt, name: "alias" }));
  expect(groups).toHaveLength(1);
  expect(groups[0]).toMatchObject({
    profiles: ["paired", "alias"], attempts: 3, verified: 2,
    totals: { input: 41, cacheRead: 9, cacheWrite: 6, output: 3, tokens: 59 },
    perVerified: { input: 20.5, cacheRead: 4.5, cacheWrite: 3, output: 1.5, tokens: 29.5 },
  });
});

test("separate each comparison dimension and keep spend visible with no delivery", () => {
  const others = ["workload", "model", "graph", "composition"].map(key =>
    ({ ...attempt, [key]: "different", verified: false }));
  const groups = summarize(lines(attempt, ...others));
  expect(groups).toHaveLength(5);
  for (const group of groups.slice(1)) {
    expect(group).toMatchObject({ attempts: 1, verified: 0, totals: { tokens: 16 }, perVerified: null });
  }
});

test("delivery reporting keeps peak occupancy separate from spend per verified delivery", () => {
  const [result] = summarize(lines({ ...attempt, peakContext: 12 }, { ...attempt, peakContext: 8 }));
  expect(result.totals).toMatchObject({ tokens: 32, peakContext: 12 });
  expect(result.perVerified).not.toHaveProperty("peakContext");
});

test("reject incomplete or inconsistent measurements", () => {
  for (const invalid of [
    { name: undefined }, { graph: undefined }, { verifier: "" }, { verified: "false" },
    { tokens: 15 }, { cacheRead: -1, tokens: 12 },
  ]) {
    expect(() => summarize(lines(attempt, { ...attempt, ...invalid }))).toThrow("line 2");
  }
});

test("preserve profile names and report verifier IDs only where recorded", () => {
  const [legacy, current] = summarize(lines(attempt, { ...attempt, verifier: "v2", name: "current" }));
  expect(legacy).not.toHaveProperty("verifier");
  expect(current).toMatchObject({ verifier: "v2", profiles: ["current"], attempts: 1 });
  expect(current).not.toHaveProperty("aliases");
});
