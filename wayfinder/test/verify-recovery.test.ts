import { expect, test } from "bun:test";
import { gitIntegration } from "../adapters/git.ts";
import { recoveryParent, verifyRecovery } from "../application/implementation.ts";
import type { State } from "../application/ports.ts";
import { project } from "./subscriptions.ts";

test("recovery proves the documents, integrated chain and parallel worker against their own parents", async () => {
  using p = project();
  const branch = "wayfinder/destination";
  const git = gitIntegration({ repo: p.repo, artifacts: p.dir, branch, check: ["true"] });
  const child = (parent: string, title: string) => p.git("commit-tree", "HEAD^{tree}", "-p", parent, "-m", title);
  const documentation = child(p.base, "Documents");
  const first = { id: "A", commit: child(documentation, "A") };
  const worker = { base: documentation, commit: child(documentation, "B") };
  const head = child(first.commit, "Combine B");
  const second = { id: "B", commit: head, worker };
  const proposal: State = {
    phase: "approval", route: "wayfinder", conversation: [], message: "", base: p.base,
    documentation, integrated: [first, second], head, recoveredHead: head,
  };
  await verifyRecovery(git, proposal);
  expect(recoveryParent(proposal)).toBe(first.commit);

  const unrelated = child(p.base, "Other");
  const merge = p.git("commit-tree", "HEAD^{tree}", "-p", first.commit, "-p", worker.commit, "-m", "Merge");
  for (const change of [
    { base: unrelated },
    { documentation: unrelated },
    { integrated: [second] },
    { integrated: [first, { ...second, worker: { ...worker, commit: unrelated } }] },
    { integrated: [first, { ...second, commit: merge }], head: merge, recoveredHead: merge },
  ]) {
    await expect(verifyRecovery(git, { ...proposal, ...change })).rejects.toThrow("direct child");
  }
  for (const change of [{ integrated: [first] }, { head: unrelated }, { recoveredHead: unrelated }]) {
    expect(() => recoveryParent({ ...proposal, ...change })).toThrow("no longer matches");
  }
  expect(await git.head()).toBeUndefined();
});
