import { obj, oneOf, str, type Static } from "@earendil-works/pi-schema";

export const proposal = obj({ decision: oneOf(["candidate", "blocked"]), summary: str({ minLength: 1 }) });
type Proposal = Static<typeof proposal>;

export function candidateWithPatch(report: Proposal, patches: readonly string[]): Proposal {
  return report.decision === "candidate" && !patches.length
    ? { decision: "blocked", summary: "Worker produced no changes." } : report;
}
