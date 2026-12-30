import { canReach, checkConformance } from "@statelyai/agent/testing";
import type { SnapshotFrom } from "xstate";
import type { Recording } from "./contract.ts";
import { wayfinder } from "./machine.ts";

// Enumerate both sides of each identity check. Real runs use actual revisions
// and Git IDs, never these representatives.
const heads = ["A", "B"];
const domain = {
  input: { revision: "current" },
  maxDepth: 16,
  payloads: () => ({
    approval: ["current", "stale"].flatMap(revision => [false, true].map(build => ({ revision, build }))),
    implement: [{ revision: "current" }, { revision: "stale" }],
    land: heads.map(head => ({ head })),
    check: heads.flatMap(head => [false, true].map(passed => ({ head, passed }))),
    review: heads.flatMap(head => ["standards", "spec"].map(axis => ({ head, axis }))),
  }),
};

type Snapshot = SnapshotFrom<typeof wayfinder>;
export const unsafe = {
  "implementation without current build approval": ({ value, context: c }: Snapshot) =>
    value === "implementing" && (!c.request?.build || c.request.revision !== c.revision),
  "review without a passing check on this commit": ({ value, context: c }: Snapshot) =>
    value === "reviewing" && (!c.head || c.checked !== c.head),
  "delivery without both reviews on the checked commit": ({ value, context: c }: Snapshot) =>
    value === "delivered" && (!c.head || c.checked !== c.head || c.spec !== c.head || c.standards !== c.head),
};

export function search(target: string | ((s: Snapshot) => boolean), machine = wayfinder) {
  return canReach(machine, target, domain);
}

export async function conform({ revision, observations }: Recording) {
  const report = await checkConformance(wayfinder, {
    input: { revision }, observations, actors: {},
    events: {
      approval: o => ({ type: o.kind, revision: o.revision, build: o.build }),
      planned: o => ({ type: o.kind }),
      implement: o => ({ type: o.kind, revision: o.revision }),
      land: o => ({ type: o.kind, head: o.head }),
      check: o => ({ type: o.kind, head: o.head, passed: o.passed }),
      review: o => ({ type: o.kind, head: o.head, axis: o.axis }),
    },
    output: {
      observes: "returned",
      matches: ({ output, observation }) => output.outcome === observation.outcome && output.head === observation.head,
    },
  });
  // Idle is a valid prefix to Stately, but these recordings claim a full run.
  if (!report.conforms || report.status !== "done") {
    throw new Error("Wayfinder deviation: " + JSON.stringify(report.deviation ?? report.status));
  }
}
