// Offline: bun wayfinder/test/replay-cost.ts replay.jsonl
import { isUsage, sumUsage } from "../../lib/runshape/eval/index.ts";
import { jobCosts, type PricedJob } from "./codex-cost.ts";

type Replay = PricedJob & {
  ticket: "A" | "B"; parent: string; workload: string; request: string | null;
  revision: string; composition: string; harness: string; verifier: string;
  reasoning: string; verified: boolean; redGreen: boolean; wallMs: number;
};

const controls = ["revision", "composition", "harness", "verifier"] as const;
const id = (value: unknown) => typeof value === "string" && value.trim().length > 0;

export function summarizeReplay(jsonl: string) {
  const rows: Replay[] = jsonl.split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
  if (!rows.length) throw new Error("No worker replays.");
  const fixtures = new Map<string, Replay>();
  const arms = new Map<string, Replay[]>();
  for (const row of rows) {
    if (!isUsage(row) || !["A", "B"].includes(row.ticket) ||
      ![row.model, row.reasoning, row.parent, row.workload].every(id) ||
      !Number.isSafeInteger(row.calls) || row.calls < (row.tokens ? 1 : 0) ||
      !Number.isFinite(row.wallMs) || row.wallMs < 0 ||
      typeof row.verified !== "boolean" || typeof row.redGreen !== "boolean" ||
      (row.request === null ? row.verified || row.calls || row.redGreen : !id(row.request))) {
      throw new Error("Invalid worker replay.");
    }
    for (const key of controls) {
      if (!id(row[key]) || row[key] !== rows[0][key]) throw new Error(`Missing or different ${key}.`);
    }
    const fixture = fixtures.get(row.ticket);
    if (fixture && (fixture.parent !== row.parent || fixture.workload !== row.workload ||
      (fixture.request && row.request && fixture.request !== row.request))) {
      throw new Error(`Worker input changed for ticket ${row.ticket}.`);
    }
    // A pre-call failure still establishes the parent and job, but has no prompt digest.
    if (!fixture?.request) fixtures.set(row.ticket, row);
    const key = JSON.stringify([row.model, row.reasoning]);
    if (!arms.has(key)) arms.set(key, []);
    arms.get(key)!.push(row);
  }

  let mix: { A: number; B: number } | undefined;
  return Array.from(arms.values(), arm => {
    const attempts = arm.length;
    const A = arm.filter(row => row.ticket === "A").length;
    const tickets = { A, B: attempts - A };
    mix ??= tickets;
    if (mix.A !== tickets.A || mix.B !== tickets.B) throw new Error("Uneven ticket mix across profiles.");
    const sum = (field: "wallMs" | "calls") => arm.reduce((n, row) => n + row[field], 0);
    const totals = sumUsage(arm);
    const verified = arm.filter(row => row.verified).length;
    return {
      model: arm[0].model, reasoning: arm[0].reasoning, tickets, attempts, verified,
      redGreen: arm.filter(row => row.redGreen).length, meanSeconds: sum("wallMs") / attempts / 1000,
      calls: sum("calls"), totals, ...jobCosts(arm, verified),
    };
  });
}

if (import.meta.main) {
  const input = Bun.argv[2] ? Bun.file(Bun.argv[2]) : Bun.stdin;
  for (const result of summarizeReplay(await input.text())) console.log(JSON.stringify(result));
}
