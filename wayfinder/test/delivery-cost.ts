// Offline: bun wayfinder/test/delivery-cost.ts [runs.jsonl]
import { isAttempt, summarizeAttempts } from "../../lib/runshape/eval/index.ts";

function* measurements(jsonl: string) {
  for (const [index, line] of jsonl.split("\n").entries()) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    const attempt = { ...row, alias: row?.name };
    if (attempt.alias === undefined || !isAttempt(attempt)) {
      throw new Error(`Invalid measurement on line ${index + 1}`);
    }
    yield attempt;
  }
}

export function summarize(jsonl: string) {
  return summarizeAttempts(measurements(jsonl)).map(({ aliases, attempts, verified, totals, perVerified, ...ids }) =>
    ({ ...ids, profiles: aliases, attempts, verified, totals, perVerified }));
}

if (import.meta.main) {
  const file = Bun.file(Bun.argv[2] ?? new URL("../measurements.jsonl", import.meta.url));
  for (const result of summarize(await file.text())) console.log(JSON.stringify(result));
}
