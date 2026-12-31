import { addUsage, counters, emptyUsage, isUsage, measured, type Usage } from "./usage.ts";

export { isUsage, sumUsage, type Usage } from "./usage.ts";
export { measureTrace } from "./trace.ts";
export { verificationReport, type VerificationRun, type VerificationReport } from "./verification.ts";

type Comparison = {
  workload: string;
  model: string;
  graph: string;
  composition: string;
  verifier?: string;
};

export type Attempt = Comparison & Usage & { verified: boolean; alias?: string };
type Group = Comparison & {
  aliases: string[];
  attempts: number;
  verified: number;
  totals: Usage;
};

export function isAttempt(value: unknown): value is Attempt {
  if (!isUsage(value)) return false;
  const { workload, model, graph, composition, verifier, verified, alias } = value as Attempt;
  const id = (v: unknown) => typeof v === "string" && v.trim().length > 0;
  return [workload, model, graph, composition].every(id) && typeof verified === "boolean" &&
    (verifier === undefined || id(verifier)) && (alias === undefined || id(alias));
}

// Each attempt includes all corrections and retries. Failed attempts contribute
// to the numerator even when the group has no verified outcome.
export function summarizeAttempts(attempts: Iterable<Attempt>) {
  const groups = new Map<string, Group>();
  for (const row of attempts) {
    if (!isAttempt(row)) throw new Error("Invalid attempt.");
    const { workload, model, graph, composition, verifier, alias } = row;
    const key = JSON.stringify([workload, model, graph, composition, verifier]);
    let group = groups.get(key);
    if (!group) {
      group = { workload, model, graph, composition, ...(verifier && { verifier }),
        aliases: [], attempts: 0, verified: 0, totals: emptyUsage() };
      groups.set(key, group);
    }
    if (alias && !group.aliases.includes(alias)) group.aliases.push(alias);
    group.attempts++;
    if (row.verified) group.verified++;
    addUsage(group.totals, row);
  }

  return [...groups.values()].map(group => {
    const { peakContext, ...spend } = group.totals;
    const perVerified = group.verified ? spend : null;
    if (perVerified) for (const k of counters) perVerified[k] /= group.verified;
    return { ...group, totals: measured(group.totals), perVerified };
  });
}
