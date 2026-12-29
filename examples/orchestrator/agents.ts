import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { compile } from "@earendil-works/pi-schema";
import { createCodex, type Pi } from "../../lib/index.ts";
import { executePi, skillReader } from "../../lib/runshape/pi/index.ts";
import { bindHarness, type Session } from "../../lib/runshape/sdk/index.ts";
import { createSubagents } from "../../lib/subagents/index.ts";
import { repositoryTools } from "../../lib/subagents/adapters/files.ts";
import { gitEnvironment, gitWorkspaces, recoverGit, type GitHandoff } from "../../lib/subagents/adapters/git.ts";
import { itemSchema } from "../reviewer/contract.ts";
import { patchText, reviewer } from "../reviewer/index.ts";
import { implement, workerToolOptions } from "./definition.ts";
import type { Execution } from "./machine.ts";
import type { Role } from "./supervisor.ts";
import { candidateWithPatch, proposal } from "./worker.ts";

export type Artifact = GitHandoff & { sha256: string };
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
async function identify(handoff?: GitHandoff) {
  return handoff && { ...handoff, sha256: digest(await readFile(handoff.patch)) };
}

// Test the exact bytes sent to review against the worker's pinned commit.
// The temporary index keeps both the checkout and the user's staging intact.
async function checkedDiff(repo: string, artifact: Artifact, signal: AbortSignal) {
  const patch = await readFile(artifact.patch);
  if (digest(patch) !== artifact.sha256) throw new Error("Patch changed after capture.");
  const text = patchText(patch);
  const dir = await mkdtemp(join(tmpdir(), "pi-review-"));
  try {
    const env = { ...gitEnvironment(), GIT_INDEX_FILE: join(dir, "index") };
    const git = (args: string[]) => promisify(execFile)("git", args, { env, cwd: repo, signal });
    await git(["read-tree", artifact.base]);
    await Bun.write(join(dir, "review.patch"), patch);
    await git(["apply", "--cached", "--check", "--whitespace=error", join(dir, "review.patch")]);
    return text;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function agents(repo: string, session: () => Session, options: {
  connect?: (model?: string) => Promise<Pi>;
  usage?: (role: Role, tokens: number) => void;
  artifacts?: string;
  base?: string;
}) {
  const { connect = createCodex, usage, artifacts, base } = options;
  const workspace = { repo, artifacts, base };
  const review = reviewer(connect, n => usage?.("reviewer", n));
  const check = compile(proposal).check;
  type Attempt = { onStart(id: string): void; artifact?: Artifact; cleanup?: Promise<void> };
  const work = bindHarness("implement", {
    contract: implement, input: compile(itemSchema).check, output: check, result: check,
    async execute(h, hooks, input, attempt: Attempt) {
      const runtime = createSubagents({
        profiles: { worker: { description: "Implement one item in isolation.", writes: true } },
        workspaces: gitWorkspaces(workspace),
        execute: child => executePi(h, { ...hooks, signal: child.signal }, {
          connect, input, schema: proposal, usage: n => usage?.("worker", n),
          tools: [...repositoryTools(child.workspace, workerToolOptions), skillReader(h)],
        }),
      });
      const child = runtime.spawn({ agent: "worker", task: input.title }, { signal: hooks.signal, onStart: attempt.onStart });
      // The SDK can return a cancelled receipt while Git is still collecting a partial patch.
      attempt.cleanup = child.then(async result => { attempt.artifact = await identify(result.handoff); });
      await attempt.cleanup;
      const result = await child;
      if (attempt.artifact && !hooks.signal.aborted) hooks.artifact(attempt.artifact.sha256);
      if (result.status !== "succeeded") throw new Error(result.error);
      return { output: result.output };
    },
    gate: candidateWithPatch,
  });
  const execution: Execution<Artifact> = {
    async work(item, onStart, signal) {
      const attempt: Attempt = { onStart };
      const receipt = await work(session(), item, signal, attempt).finally(() => attempt.cleanup);
      const { artifact } = attempt;
      if (receipt.status !== "completed") return { artifact, error: receipt.reason, failure: receipt.status };
      const report = receipt.value;
      if (report.decision === "blocked") return { artifact, error: report.summary.trim() || "Worker blocked." };
      return { artifact, summary: report.summary };
    },
    async recover(id) {
      const artifact = await identify(await recoverGit(workspace, id));
      return { recovered: true, artifact, failure: "interrupted", error: "Worker interrupted before a durable decision." };
    },
    async intact(artifact) {
      return readFile(artifact.patch).then(data => digest(data) === artifact.sha256, () => false);
    },
    async review(item, artifact, signal) {
      const active = session();
      const diff = await checkedDiff(repo, artifact, AbortSignal.any([signal, active.signal]));
      return review.reviewPatch(active, { item, diff }, signal);
    },
  };
  return { execution, bindings: [work, review.binding] };
}
