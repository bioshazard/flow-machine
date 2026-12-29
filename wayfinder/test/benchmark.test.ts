import { expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyCandidate } from "./benchmark.ts";
import { implement, project } from "./subscriptions.ts";

test("verification checks each committed ticket and catches a missing expiry test", async () => {
  using p = project();
  const source = join(p.repo, "subscription.js");
  const checks = join(p.repo, "check.js");
  function commit(title: string) {
    p.git("add", ".");
    p.git("commit", "-qm", title);
    return p.git("rev-parse", "HEAD");
  }
  writeFileSync(join(p.repo, "package.json"), '{"type":"module"}');
  const base = commit("Use ES modules");
  implement(p.repo, "A");
  appendFileSync(checks, "assert.equal(subscriptions.active(paid, 29), true);\nassert.equal(subscriptions.active(paid, 30), false);\n");
  const cancel = commit("Cancel renewal");
  appendFileSync(source, "export const undo = (s, now) => ({ ...s, renew: s.renew || now < s.paidUntil });\n");
  appendFileSync(checks, "assert.equal(subscriptions.undo(paid, 31).renew, true);\n");
  const undo = commit("Restore renewal");
  appendFileSync(checks, "assert.equal(subscriptions.undo(cancelled, 31).renew, false);\n");
  const covered = commit("Cover after expiry");
  writeFileSync(source, "throw new Error('uncommitted');");

  await verifyCandidate(p.repo, base, cancel, false);
  await expect(verifyCandidate(p.repo, cancel, undo, true)).rejects.toThrow("check.js missed undo");
  await expect(verifyCandidate(p.repo, undo, covered, true)).rejects.toThrow();
  await verifyCandidate(p.repo, undo, covered, true, true);
  await expect(verifyCandidate(p.repo, base, covered, true, true)).rejects.toThrow();
});

test("a ticket cannot change file permissions alongside the allowed edits", async () => {
  using p = project();
  implement(p.repo, "A");
  appendFileSync(join(p.repo, "check.js"), "assert.equal(subscriptions.active(paid, 29), true);\n");
  p.git("add", "--chmod=+x", "check.js", "subscription.js");
  p.git("commit", "-qm", "Change modes");
  await expect(verifyCandidate(p.repo, p.base, p.git("rev-parse", "HEAD"), false)).rejects.toThrow("mode change");
});
