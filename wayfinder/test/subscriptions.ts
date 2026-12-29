import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Keep the recorded comparison's routing fixed as the application defaults evolve.
export const comparison = {
  sizes: { interview: "medium", spec: "large", slice: "small", implement: "large",
    specReview: "medium", standardsReview: "medium" },
  reasoning: { spec: "medium", slice: "medium", specReview: "medium", standardsReview: "medium" },
} as const;

export const testing = [{
  seam: "Exported subscription functions",
  catches: "Losing paid access immediately after cancellation.",
  misses: "Whether the billing service stops charging.",
}];

export const spec = {
  title: "Let customers manage cancellation",
  body: "Keep access through the paid period and allow undo before expiry.\n\n### Out of scope\n\nPlan changes.",
  testing,
};
export const tickets = [
  { id: "A", title: "Schedule cancellation", body: "Keep access through the paid period.", dependsOn: [] },
  { id: "B", title: "Undo cancellation", body: "Allow undo before expiry.", dependsOn: ["A"] },
];

export function implement(cwd: string, id: string) {
  const file = join(cwd, "subscription.js");
  if (id === "A") appendFileSync(file, "export const cancel = s => ({ ...s, renew: false });\n");
  else if (id === "B") appendFileSync(file, "export const undo = (s, now) => ({ ...s, renew: now < s.paidUntil });\n");
  else appendFileSync(file, "export const canUndo = (s, now) => !s.renew && now < s.paidUntil;\n");
}

const checks = `import assert from "node:assert/strict";
import * as subscriptions from "./subscription.js";
const paid = { renew: true, paidUntil: 30 };
const cancelled = subscriptions.cancel(paid);
assert.deepEqual(cancelled, { renew: false, paidUntil: 30 });
assert.equal(subscriptions.active(cancelled, 29), true);
assert.equal(subscriptions.active(cancelled, 30), false);
if (subscriptions.undo) {
  assert.deepEqual(subscriptions.undo(cancelled, 15), paid);
  assert.deepEqual(subscriptions.undo(cancelled, 30), cancelled);
}
if (subscriptions.canUndo) {
  assert.equal(subscriptions.canUndo(cancelled, 15), true);
  assert.equal(subscriptions.canUndo(cancelled, 30), false);
}
console.log("subscription checks passed");
`;

export function project() {
  return repository({
    "subscription.js": "export const active = (s, now) => now < s.paidUntil;",
    "check.js": checks.trimEnd(),
  }, "Paid subscriptions");
}

export function benchmarkProject() {
  const files = {
    "AGENTS.md": "This is a standalone JavaScript library. Keep exported functions pure and preserve unrelated fields. No external dependencies. Test new behavior by adding assertions to check.js, keeping the existing checks. No UI or integration with billing services.",
    "package.json": '{"name":"subscription-demo","private":true,"type":"module"}',
    "subscription.js": "// A subscription has a boolean renew flag and an exclusive numeric paidUntil timestamp.\nexport const active = (s, now) => now < s.paidUntil;",
    "check.js": `import assert from "node:assert/strict";
import { active } from "./subscription.js";
const paid = Object.freeze({ renew: true, paidUntil: 30 });
assert.equal(active(paid, 29), true);
assert.equal(active(paid, 30), false);
console.log("Access checks passed.");`,
  };
  return repository(files, "Start with paid access and scheduled renewal");
}

function repository(files: Record<string, string>, title: string) {
  const root = mkdtempSync(join(tmpdir(), "sdlc-"));
  const repo = join(root, "shop");
  mkdirSync(repo);
  // The parent commit is part of the implementation prompt. Keep its metadata stable.
  const date = "2025-01-01T00:00:00Z";
  const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.org");
  git("config", "commit.gpgSign", "false");
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, name), text + "\n");
  git("add", ".");
  git("commit", "-qm", title);
  return {
    repo, dir: join(root, "state"), git, base: git("rev-parse", "HEAD"),
    [Symbol.dispose]() { rmSync(root, { recursive: true, force: true }); },
  };
}
