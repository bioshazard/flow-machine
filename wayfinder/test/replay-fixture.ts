import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { digest } from "../../lib/runshape/core/index.ts";
import type { Job, Spec, Ticket } from "../domain/contracts.ts";
import { benchmarkProject, implement, testing } from "./subscriptions.ts";

const tickets: Ticket[] = [
  {
    id: "A", title: "Schedule cancellation", dependsOn: [],
    body: [
      "Export cancel(s) to set renew to false at any time, even at or after expiry. Leave undo for ticket B.",
      "Test cancellation, repeated cancellation and unchanged paid access in check.js.",
    ].join("\n\n"),
  },
  {
    id: "B", title: "Undo cancellation", dependsOn: ["A"],
    body: [
      "Export undo(s, now) to restore renewal on a cancelled subscription only while now < paidUntil.",
      "At or after expiry a cancellation stands. Undo on a renewing subscription always preserves its values.",
      "Test undo before, at and after expiry, including repeats, through the exported functions in check.js.",
    ].join("\n\n"),
  },
];
const spec: Spec = {
  title: "Cancel automatic renewal and allow customers to change their minds until paid access expires",
  body: [
    "Customers can cancel at any time and undo before the exclusive expiry. Neither action changes access.",
    "Assume valid inputs. Preserve paidUntil, unrelated fields and the existing active function. Use immutable plain data. Object identity does not matter.",
    "### Out of scope",
    "UI, external systems, plan changes and new dependencies.",
  ].join("\n\n"),
  testing,
};
const revision = digest({ spec, tickets });

export function replayFixture(ticket: "A" | "B") {
  const p = benchmarkProject();
  // Undo always starts from the same reference cancellation change, independent of every trial.
  if (ticket === "B") {
    implement(p.repo, "A");
    const path = join(p.repo, "check.js");
    const checks = readFileSync(path, "utf8").replace("{ active }", "{ active, cancel }");
    writeFileSync(path, checks + `
const cancelled = Object.freeze(cancel(paid));
assert.deepEqual(cancelled, { ...paid, renew: false });
assert.deepEqual(cancel(cancelled), cancelled);
assert.equal(active(cancelled, 29), true);
assert.equal(active(cancelled, 30), false);
`);
    p.git("commit", "-qam", tickets[0].title);
  }
  const parent = p.git("rev-parse", "HEAD");
  const job: Extract<Job, { slot: "implement" }> = {
    slot: "implement", parent, approved: { revision, build: true },
    spec: structuredClone(spec), ticket: structuredClone(tickets[ticket === "A" ? 0 : 1]),
  };
  return { ...p, base: parent, job };
}
