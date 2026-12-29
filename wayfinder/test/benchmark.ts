import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { State } from "../application/ports.ts";

const exec = promisify(execFile);
const limits = { timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 256_000 } as const;

// Hidden from workers. Exercise both renewal states and exclusive boundaries beyond the example.
const probe = `
import assert from "node:assert/strict";
import * as api from "./subscription.js";
const complete = process.argv[2] === "both";
assert.equal("undo" in api, complete);
for (const paidUntil of [0, 1, 30, 100.5, 1e12]) {
  for (const renew of [false, true]) {
    const input = Object.freeze({ renew, paidUntil, account: "member", count: 0 });
    const cancelled = Object.freeze(api.cancel(input));
    assert.deepEqual(cancelled, { ...input, renew: false });
    assert.deepEqual(api.cancel(cancelled), cancelled);
    for (const now of [paidUntil - 1, paidUntil, paidUntil + 1]) {
      const before = now < paidUntil;
      assert.equal(api.active(input, now), before);
      assert.equal(api.active(cancelled, now), before);
      if (!complete) continue;
      const restored = Object.freeze(api.undo(cancelled, now));
      assert.deepEqual(restored, { ...input, renew: before });
      assert.deepEqual(api.undo(input, now), { ...input, renew: renew || before });
      assert.deepEqual(api.undo(restored, now), restored);
      assert.equal(api.active(restored, now), before);
    }
  }
}
console.log("verified");
`;

async function checkSnapshot(cwd: string, complete: boolean) {
  const run = (...args: string[]) => exec("node",
    ["--permission", "--allow-fs-read=.", "--max-old-space-size=64", ...args],
    { cwd, env: { PATH: process.env.PATH }, ...limits });
  await writeFile(join(cwd, "verify.mjs"), probe);
  const result = await run("verify.mjs", complete ? "both" : "cancel");
  assert.ok(result.stdout.trimEnd().endsWith("verified"));
  await run("check.js");

  // Check coverage of the two original access assertions and each new behavior.
  const faults = [
    "active = (s, now) => s.renew && now < s.paidUntil ? false : api.active(s, now)",
    "active = (s, now) => s.renew && now === s.paidUntil ? true : api.active(s, now)",
    "cancel = s => s",
  ];
  if (complete) {
    for (const comparison of ["<", "===", ">"]) {
      faults.push(`undo = (s, now) => !s.renew && now ${comparison} s.paidUntil
        ? { ...s, renew: ${comparison !== "<"} } : api.undo(s, now)`);
    }
  }
  const file = join(cwd, "subscription.js");
  await rename(file, join(cwd, "original.js"));
  for (const fault of faults) {
    await writeFile(file, `import * as api from "./original.js"; export * from "./original.js"; export const ${fault};`);
    await assert.rejects(run("check.js"), /ERR_ASSERTION/, "check.js missed " + fault);
  }
}

function gitIn(repo: string) {
  return async (...args: string[]) => (await exec("git",
    ["--no-replace-objects", "-c", "core.fsmonitor=false", ...args],
    { cwd: repo, env: { PATH: process.env.PATH }, ...limits })).stdout;
}

export async function verifyCandidate(
  repo: string, parent: string, commit: string, complete: boolean, correction = false,
): Promise<void> {
  const git = gitIn(repo);
  for (const id of [parent, commit]) assert.match(id, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
  assert.equal((await git("rev-list", "-1", "--parents", commit)).trim(), commit + " " + parent);
  const paths = (await git("diff", "--no-renames", "--name-only", parent, commit, "--")).trimEnd().split("\n");
  const allowed = ["check.js", "subscription.js"];
  if (correction) assert.ok(paths.every(path => allowed.includes(path)), "Unexpected corrective paths: " + paths.join(", "));
  else assert.deepEqual(paths, allowed);
  assert.equal(await git("diff", "--summary", parent, commit, "--"), "");

  // Extract only regular blobs, never the working tree, Git metadata or host credentials.
  const cwd = await mkdtemp(join(tmpdir(), "verify-subscription-"));
  try {
    for (const path of [...allowed, "package.json"]) {
      await writeFile(join(cwd, path), await git("cat-file", "blob", commit + ":" + path));
    }
    await checkSnapshot(cwd, complete);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export async function verify(repo: string, state: State): Promise<void> {
  const git = gitIn(repo);
  const { base, head, tickets, integrated } = state;
  assert.equal(state.phase, "delivered");
  assert.equal(state.route, "spec");
  assert.ok(base && head && state.revision && state.approved?.build && state.approved.revision === state.revision);
  assert.ok(tickets?.length === 2 && tickets[0].id !== tickets[1].id);
  const ordered = tickets.toSorted((a,b) => a.dependsOn.length - b.dependsOn.length);
  assert.deepEqual(ordered.map(t => t.dependsOn), [[], [ordered[0].id]]);
  assert.deepEqual(integrated.slice(0, 2).map(i => i.id), ordered.map(t => t.id));
  assert.ok(integrated.length === 2 || (integrated.length === 3 && integrated[2].id === "review-" + integrated[1].commit));
  assert.equal(integrated.at(-1)!.commit, head);
  assert.deepEqual(state.reviews?.map(r => r.head), integrated.slice(1).map(i => i.commit));
  const final = state.reviews!.at(-1)!;
  assert.equal(final.standards.findings.length + final.spec.findings.length, 0);
  assert.equal((await git("symbolic-ref", "HEAD")).trim(), "refs/heads/main");
  assert.equal((await git("rev-parse", "HEAD")).trim(), base);
  assert.equal(await git("status", "--porcelain", "--ignored", "--untracked-files=all"), "");
  assert.equal((await git("worktree", "list", "--porcelain")).match(/^worktree /gm)?.length, 1);
  assert.equal((await git("for-each-ref", "--format=%(objectname)", "refs/heads/wayfinder/")).trim(), head);

  let parent = base;
  for (const [index, { commit }] of integrated.entries()) {
    await verifyCandidate(repo, parent, commit, index > 0, index > 1);
    parent = commit;
  }
}
