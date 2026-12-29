import { execFile, execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { dirname, join, posix, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { artifactDigest } from "../../lib/artifacts.ts";
import { gitEnvironment } from "../../lib/subagents/adapters/git.ts";
import { CheckFailure, MergeRequired, ReviewBlocked, ReworkRequired, type ArtifactInfo, type Baseline, type Integration, type ObserveStep, type ReadReviewFile } from "../application/ports.ts";
import { credential, safeText, visible } from "../application/file-policy.ts";
import { runStep } from "../application/step.ts";
import { runCheck, runPreparation } from "./check.ts";

const exec = promisify(execFile);
const gitConfig = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await exec("git", [...gitConfig, ...args], {
    cwd, timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
    env: {
      ...gitEnvironment(), GIT_NO_REPLACE_OBJECTS: "1",
      // An inherited literal or case-insensitive mode can turn one exact
      // exclusion into a filter that hides unrelated paths.
      GIT_LITERAL_PATHSPECS: "0", GIT_ICASE_PATHSPECS: "0", GIT_GLOB_PATHSPECS: "0", GIT_NOGLOB_PATHSPECS: "0",
      GIT_AUTHOR_NAME: "Wayfinder", GIT_AUTHOR_EMAIL: "wayfinder@localhost",
      GIT_COMMITTER_NAME: "Wayfinder", GIT_COMMITTER_EMAIL: "wayfinder@localhost",
    },
  });
  return args[0] === "diff" || args[0] === "cat-file" ? stdout : stdout.trimEnd();
}

function oid(value: string) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)) throw new Error("Expected a full Git object ID.");
  return value;
}

type ArtifactBlob = { path: string; mode: "100644" | "100755"; oid: string; size: number };

// Read raw objects, never a checkout affected by filters, tests or subsequent edits.
async function importedDigest(repo: string, files: ArtifactBlob[], bytes: number, signal: AbortSignal) {
  const batch = exec("git", ["cat-file", "--batch"], {
    cwd: repo, env: { ...gitEnvironment(), GIT_NO_REPLACE_OBJECTS: "1" }, signal,
    encoding: "buffer", timeout: 60_000, maxBuffer: bytes + files.length * 100,
  });
  batch.child.stdin!.end(files.map(file => file.oid + "\n").join(""));
  const { stdout } = await batch;
  let cursor = 0;
  return artifactDigest(new Map(files.map(({ path, mode, oid, size }) => {
    const header = oid + " blob " + size + "\n";
    const start = cursor + header.length;
    const end = start + size;
    if (stdout.toString("ascii", cursor, start) !== header || stdout[end] !== 10) throw new Error("Invalid Git blob.");
    cursor = end + 1;
    return [path, { mode, data: stdout.subarray(start, end) }];
  })));
}

// A copied directory can change after the tool runs. Recognize it again at
// each review, from the exact commit that passed the check. No path from a
// worker or ticket can exempt a file, deletion or replacement from the diff.
async function verifiedImports(repo: string, base: string, head: string, grants: readonly ArtifactInfo[],
  signal: AbortSignal) {
  const verified: (ArtifactInfo & { path: string })[] = [];
  if (!grants.length) return verified;
  const previous = new Set((await git(repo, "ls-tree", "-rtz", "--name-only", base)).split("\0"));
  const tree = (await git(repo, "ls-tree", "-rtzl", head)).split("\0").filter(Boolean).map(entry => {
    const [, mode, oid, size, path] = /^(\d+) \w+ ([a-f0-9]+) +(-|\d+)\t(.+)$/s.exec(entry)!;
    return { mode, oid, size: Number(size), path };
  });
  const limit = Math.max(...grants.map(g => g.files));
  const available = new Set(grants);
  // ls-tree keeps the descendants of a directory together, including hidden files.
  directory: for (let i = 0; i < tree.length && available.size; i++) {
    const { path, mode } = tree[i];
    if (mode !== "040000" || previous.has(path) || !visible(path) || path.includes("\uFFFD")) continue;
    signal.throwIfAborted();
    const prefix = path + "/";
    const files: ArtifactBlob[] = [];
    let bytes = 0;
    let j = i + 1;
    for (; tree[j]?.path.startsWith(prefix); j++) {
      const entry = tree[j];
      const mode = entry.mode;
      if (mode === "040000") continue;
      if ((mode !== "100644" && mode !== "100755") || files.length === limit) continue directory;
      files.push({ ...entry, mode, path: entry.path.slice(prefix.length) });
      bytes += entry.size;
    }
    const possible = [...available].filter(pin => pin.files === files.length && pin.bytes === bytes);
    if (!possible.length) continue;
    const observed = await importedDigest(repo, files, bytes, signal);
    const match = possible.find(pin => pin.digest === observed);
    if (!match) continue;
    verified.push({ id: match.id, ticket: match.ticket, digest: match.digest, bytes, files: files.length, path });
    available.delete(match);
    i = j - 1;
  }
  return verified;
}

// A known guide can be out of scope. Other documents are discoverable on demand.
function standardApplies(path: string, scopes: Set<string>) {
  const name = posix.basename(path);
  const applicable = scopes.has(posix.dirname(path));
  if (name === "AGENTS.md") return applicable;
  if (!/^(?:contributing|coding[-_]standards|style[-_]?guide|code[-_]style)\.md$/i.test(name)) return undefined;
  return applicable || path.startsWith("docs/") || path === ".github/CONTRIBUTING.md";
}

// Resolve paths to object IDs once. A reader never supplies a Git revision,
// pathspec or working-copy path, and links and submodules are never followed.
async function blobs(repo: string, commit: string) {
  const files = new Map<string, { blob: string; size: number }>();
  for (const entry of (await git(repo, "ls-tree", "-rlz", oid(commit))).split("\0")) {
    const file = /^100(?:644|755) blob ([a-f0-9]+) +(\d+)\t(.+)$/s.exec(entry);
    if (file) files.set(file[3], { blob: file[1], size: Number(file[2]) });
  }
  return files;
}

class UnsupportedStandards extends Error {}

// Resolve rules against the original tree. A candidate cannot relax the rules
// governing its own review. Include both sides of moves across directories.
async function reviewStandards(repo: string, base: string, head: string, signal: AbortSignal) {
  const changed = await git(repo, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", base, head, "--");
  const scopes = new Set(["."]);
  for (const path of changed.split("\0")) {
    for (let dir = posix.dirname(path); !scopes.has(dir); dir = posix.dirname(dir)) scopes.add(dir);
  }

  const sources: { path: string; text: string }[] = [];
  let remaining = 64_000;
  let files = 0;
  const original = await blobs(repo, base);
  for (const [path, { blob, size }] of original) {
    if (!standardApplies(path, scopes)) continue;
    signal.throwIfAborted();
    remaining -= size;
    files++;
    if (remaining < 0 || files > 24) throw new UnsupportedStandards("Review standards exceed 24 files or 64 KB.");
    const text = await git(repo, "cat-file", "blob", blob);
    if (/[\0\uFFFD]/.test(text) || path.includes("\uFFFD")) {
      throw new UnsupportedStandards("Review standards require UTF-8 text and paths.");
    }
    if (text.trim()) sources.push({ path, text });
  }
  let candidate: typeof original | undefined;
  const readReviewFile: ReadReviewFile = async (axis, path) => {
    signal.throwIfAborted();
    const docs = axis === "standardsReview";
    const tree = docs ? original : (candidate ??= await blobs(repo, head));
    const allowed = (key: string) => visible(key) && !key.includes("\uFFFD") &&
      (!docs || (standardApplies(key, scopes) ?? /\.(?:mdx?|markdown|rst|adoc|txt)$/i.test(key)));
    if (path === undefined) {
      const names = [...tree.keys()].filter(allowed).join("\n");
      return names.length > 32_000 ? names.slice(0, 32_000) + "\n(list truncated)" : names || "(empty)";
    }
    const file = tree.get(path);
    if (!file || !allowed(path) || file.size > 64_000) throw new Error("Unavailable review file.");
    const text = await git(repo, "cat-file", "blob", file.blob);
    if (!safeText(text) || credential.test(text) || text.includes("\uFFFD")) throw new Error("Unavailable review file.");
    return text;
  };
  return { standards: sources, readReviewFile };
}

// Check the existing ancestor before mkdir, including when a symlink points back into the repo.
export function outside(repo: string, path: string): void {
  let dir;
  try { dir = realpathSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return outside(repo, dirname(path));
  }
  if (dir === repo || dir.startsWith(repo + sep)) throw new Error("Keep state and artifacts outside the repository.");
}

// Keep both short discovery probes synchronous. The async HEAD probe
// intermittently exited with SIGPIPE during background research.
function probe(cwd: string, ...args: string[]) {
  return execFileSync("git", [...gitConfig, "rev-parse", ...args], {
    cwd, env: { ...gitEnvironment(), LC_ALL: "C", GIT_NO_REPLACE_OBJECTS: "1" },
    encoding: "utf8", timeout: 10_000, stdio: "pipe",
  }).replace(/\n$/, "");
}

function discover(cwd: string) {
  try {
    return realpathSync(probe(cwd, "--show-toplevel"));
  } catch (error) {
    // Git can also report "not a git repository" for a damaged .git directory.
    if (!(error instanceof Error && "stderr" in error &&
        String(error.stderr).startsWith("fatal: not a git repository (or any"))) throw error;
    for (let dir = cwd; ; dir = dirname(dir)) {
      if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) throw error;
      if (dirname(dir) === dir) return;
    }
  }
}

export function projectRoot(cwd: string) {
  const path = realpathSync(cwd);
  return discover(path) ?? path;
}

async function baseline(repo: string): Promise<Baseline> {
  const root = discover(repo);
  if ((root ?? realpathSync(repo)) !== repo) throw new Error("The Git project root changed. Reopen the project.");
  if (!root) return (await readdir(repo)).length ? "needsCommit" : "uninitialized";
  try {
    oid(probe(repo, "--verify", "--quiet", "HEAD^{commit}"));
    return "ready";
  } catch (error) {
    if (!(error instanceof Error && "status" in error && error.status === 1)) throw error;
  }
  // Only a new, empty repository qualifies. Leave orphan branches, linked
  // worktrees and staged content (even after a file is deleted) to the owner.
  if ((await readdir(repo)).some(name => name !== ".git") ||
      !lstatSync(join(repo, ".git")).isDirectory() ||
      await git(repo, "ls-files", "-z") || await git(repo, "for-each-ref", "--count=1")) return "needsCommit";
  return "unborn";
}

async function initialize(repo: string, expected: "uninitialized" | "unborn") {
  const changed = "Project changed or contains files. Create your own first commit, then use /resume.";
  if (await baseline(repo) !== expected) throw new Error(changed);
  if (expected === "uninitialized") {
    await git(repo, "init", "-q", "--template=");
    if (await baseline(repo) !== "unborn") throw new Error(changed);
  }
  const branch = await git(repo, "symbolic-ref", "HEAD");
  if (!branch.startsWith("refs/heads/")) throw new Error(changed);
  // Never read the index into the commit. Create the ref only if still absent.
  const tree = oid(await git(repo, "hash-object", "-w", "-t", "tree", "/dev/null"));
  const commit = oid(await git(repo, "commit-tree", tree, "-m", "Initial commit"));
  if (await baseline(repo) !== "unborn" || await git(repo, "symbolic-ref", "HEAD") !== branch) throw new Error(changed);
  await git(repo, "update-ref", "--no-deref", branch, commit, "");
}

async function checkoutChanged(cwd: string, commit: string) {
  return await git(cwd, "rev-parse", "HEAD") !== commit ||
    await git(cwd, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none") !== "";
}

export function gitIntegration(options: {
  repo: string; branch: string; artifacts: string; check: string[]; prepare?: string[]; quickCheck?: string[]; onStep?: ObserveStep;
  reviewArtifacts?: () => readonly ArtifactInfo[];
}): Integration {
  const { branch } = options;
  const check = [...options.check];
  const quickCheck = options.quickCheck?.slice() ?? check;
  const prepare = options.prepare && [...options.prepare];
  if (prepare && !prepare[0]) throw new Error("Expected a worktree preparation command.");
  if (!check[0] || !quickCheck[0] || !/^wayfinder\/[A-Za-z0-9][A-Za-z0-9_-]*$/.test(branch)) {
    throw new Error("Expected a check and an integration branch.");
  }
  const ref = "refs/heads/" + branch;
  const pins = "refs/" + branch + "/candidates/";
  const owner = "Temporary worktree for " + branch;
  const repo = resolve(options.repo);
  const artifacts = resolve(options.artifacts);

  async function worktree(commit: string, signal: AbortSignal, run: (cwd: string) => Promise<string>) {
    signal.throwIfAborted();
    oid(commit);
    outside(await git(repo, "rev-parse", "--show-toplevel"), artifacts);
    await mkdir(artifacts, { recursive: true, mode: 0o700 });
    const cwd = await mkdtemp(join(artifacts, "work-"));
    // Always let Git finish registration and removal, even if the caller cancels.
    try {
      await git(repo, "worktree", "add", "--detach", "--lock", "--reason", owner, cwd, commit);
    } catch (error) {
      await rm(cwd, { recursive: true, force: true });
      throw error;
    }
    try {
      // Rebuild ignored dependencies independently for each worker and verified commit.
      if (prepare) {
        await runPreparation(cwd, prepare, signal);
        if (await checkoutChanged(cwd, commit)) {
          throw new Error("Worktree preparation changed the checkout. Only ignored files may be generated.");
        }
      }
      signal.throwIfAborted();
      return await run(cwd);
    } finally {
      await git(repo, "worktree", "remove", "--force", "--force", cwd);
    }
  }

  // Check the committed snapshot in a fresh checkout, without any ignored worker files.
  function verify(commit: string, phase: "candidate" | "final", signal: AbortSignal) {
    return worktree(commit, signal, async cwd => {
      const result = phase === "final" ? await runCheck(cwd, check, signal, "final") : await runCheck(cwd, quickCheck, signal);
      if (await checkoutChanged(cwd, commit)) {
        throw new ReworkRequired("Check changed the candidate checkout.");
      }
      return result;
    });
  }

  // Only a review inside the active edit can reuse the full suite that
  // just checked its snapshot. A retry or later inspection must run it again.
  const snapshotChecks = new Map<string, string>();
  const sameCheck = JSON.stringify(quickCheck) === JSON.stringify(check);

  // SQLite stores object IDs. A private ref keeps each candidate
  // reachable after its detached worktree is removed, even across Git GC.
  async function pin(candidate: string, signal: AbortSignal) {
    signal.throwIfAborted();
    await git(repo, "update-ref", "--no-deref", pins + candidate, candidate);
  }

  async function checked(candidate: string, signal: AbortSignal, full = false) {
    const output = await verify(candidate, full ? "final" : "candidate", signal);
    await pin(candidate, signal);
    return output;
  }

  async function child(parent: string, candidate: string) {
    if (await git(repo, "rev-list", "--parents", "-1", oid(candidate)) !== candidate + " " + oid(parent)) {
      throw new Error("Candidate must be a direct child of the expected parent.");
    }
  }

  async function prepareCandidate(parent: string, title: string, edit: Parameters<Integration["prepare"]>[2],
    signal: AbortSignal, verification?: "deferred", merged?: string) {
    const snapshots = new Map<string, string>();
    async function candidate(tree: string, full = false) {
      signal.throwIfAborted();
      const prior = snapshots.get(tree);
      if (prior) return prior;
      const commit = await git(repo, "commit-tree", tree, "-p", parent, "-m", title);
      if (verification === "deferred") {
        await pin(commit, signal);
      } else {
        const output = await runStep({ signal, onStep: options.onStep }, "verifyCandidate", () => checked(commit, signal, full));
        if (full) snapshotChecks.set(commit, output);
      }
      snapshots.set(tree, commit);
      return commit;
    }
    const tree = await worktree(parent, signal, async cwd => {
      // Materialize the merge result (including conflict markers) only
      // inside a fresh checkout of the integration head.
      if (merged) await git(cwd, "read-tree", "--reset", "-u", oid(merged));
      async function freeze(paths?: void | readonly string[]) {
        signal.throwIfAborted();
        if (await git(cwd, "rev-parse", "HEAD") !== parent) throw new Error("Worker changed HEAD.");
        if (paths?.length === 0) return "";
        // An ignored document must fail the batch instead of silently disappearing.
        await git(cwd, "--literal-pathspecs", "add", "-A", "--", ...(paths ?? ["."]));
        if (merged) {
          // Ask Git to detect new conflict markers, even if the project has no lint.
          try {
            await git(cwd, "-c", "core.whitespace=-blank-at-eol,-blank-at-eof,-space-before-tab",
              "diff", "--cached", "--check", "--no-ext-diff", "--no-textconv", "HEAD", "--");
          } catch (error) {
            if (error instanceof Error && "code" in error && error.code === 2) {
              throw new ReworkRequired("Merge still contains conflict markers.");
            }
            throw error;
          }
        }
        const tree = await git(cwd, "write-tree");
        if (tree === await git(cwd, "rev-parse", parent + "^{tree}")) throw new Error("Empty change.");
        return tree;
      }
      async function snapshot() {
        // Staging for review must not affect later edits or a final path restriction.
        const index = await git(cwd, "write-tree");
        const tree = await freeze().finally(() => git(cwd, "read-tree", index));
        return candidate(tree, sameCheck);
      }
      try {
        return await freeze(await edit(cwd, merged || verification === "deferred" ? undefined : snapshot));
      } finally {
        for (const commit of snapshots.values()) snapshotChecks.delete(commit);
      }
    });
    return tree ? candidate(tree) : parent;
  }

  return {
    baseline: () => baseline(repo),
    initialize: expected => initialize(repo, expected),
    async base() {
      return oid(await git(repo, "rev-parse", "--verify", "HEAD^{commit}"));
    },
    async head() {
      try {
        return oid(await git(repo, "rev-parse", "--verify", "--quiet", "--end-of-options", ref));
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === 1) return undefined;
        throw error;
      }
    },
    prepare: prepareCandidate,
    resolve(head, tree, title, edit, signal, verification) {
      return prepareCandidate(head, title, edit, signal, verification, tree);
    },
    async combine(parent, candidate, head, signal, verification) {
      signal.throwIfAborted();
      await child(parent, candidate);
      try {
        await git(repo, "merge-base", "--is-ancestor", parent, oid(head));
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === 1) {
          throw new Error("The integration tip does not descend from the worker's starting commit.");
        }
        throw error;
      }
      // Merge without modifying any checkout. The linear child contains the
      // combined tree, so any intermediate check runs on the actual result.
      let tree;
      try {
        tree = oid(await git(repo, "merge-tree", "--write-tree", "--no-messages", "--name-only", head, candidate));
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === 1) {
          const [merged, ...files] = String("stdout" in error ? error.stdout : "").split("\n");
          throw new MergeRequired(oid(merged), "Merge conflict.\n" + files.join("\n").trimEnd());
        }
        throw error;
      }
      if (tree === await git(repo, "rev-parse", head + "^{tree}")) {
        throw new ReworkRequired("This ticket adds no changes to the current integration tip.");
      }
      const title = await git(repo, "log", "-1", "--format=%B", candidate);
      try {
        const combined = await git(repo, "commit-tree", tree, "-p", head, "-m", title);
        if (verification === "deferred") await pin(combined, signal);
        else await checked(combined, signal);
        return combined;
      } catch (error) {
        if (error instanceof CheckFailure) throw new MergeRequired(tree, error.message);
        throw error;
      }
    },
    async prune(keep) {
      // The effort lock is still held and all its workers have settled.
      // Only a killed process can leave one of our registered checkouts.
      const trees = await git(repo, "worktree", "list", "--porcelain", "-z");
      for (const record of trees.split("\0\0")) {
        const [first, ...fields] = record.split("\0");
        if (!fields.includes("locked " + owner) || !fields.includes("detached")) continue;
        const cwd = first.slice("worktree ".length);
        if (dirname(cwd) === realpathSync(artifacts) && /^work-[a-zA-Z0-9]{6}$/.test(posix.basename(cwd))) {
          await git(repo, "worktree", "remove", "--force", "--force", cwd);
        }
      }
      const retained = new Set(keep.map(oid));
      const list = await git(repo, "for-each-ref", "--format=%(refname) %(objectname)", pins);
      for (const line of list.split("\n")) {
        const [name, commit] = line.split(" ");
        if (name === pins + commit && !retained.has(commit)) {
          await git(repo, "update-ref", "--no-deref", "-d", name, commit);
        }
      }
    },
    verifyChild: child,
    async advance(parent, candidate, first) {
      await child(parent, candidate);
      const fields = (await git(repo, "worktree", "list", "--porcelain", "-z")).split("\0");
      if (fields.includes("branch " + ref)) throw new Error("Integration branch is checked out.");
      await git(repo, "update-ref", "--no-deref", ref, candidate, first ? "" : parent);
    },
    async inspect(base, head, signal) {
      signal.throwIfAborted();
      const checks = snapshotChecks.get(head) ?? await verify(head, "final", signal);
      snapshotChecks.delete(head);
      signal.throwIfAborted();
      const tooLarge = () => new ReviewBlocked("diff", checks, "The combined diff exceeds the 240 KB automated review limit.");
      let diff: string;
      try {
        const imports = await verifiedImports(repo, oid(base), oid(head), options.reviewArtifacts?.() ?? [], signal);
        const exclude = imports.map(({ path }) => ":(top,exclude,literal)" + path);
        diff = await git(repo, "diff", "--no-ext-diff", "--no-textconv", base, head, "--", ...exclude);
        if (imports.length) diff = "Host verified these new directories against pinned artifacts. " +
          "Their contents are omitted from the diff.\n" + imports.map(item => JSON.stringify(item)).join("\n") + "\n\n" + diff;
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw tooLarge();
        throw error;
      }
      if (!diff.trim()) throw new ReviewBlocked("empty", checks, "There is no net change to review.");
      if (/^Binary files .* differ$/m.test(diff)) throw new ReviewBlocked("binary", checks, "The change includes binary files outside automated review.");
      if (Buffer.byteLength(diff) > 240_000) throw tooLarge();
      const evidence = await reviewStandards(repo, base, head, signal).catch(error => {
        if (error instanceof UnsupportedStandards) throw new ReviewBlocked("standards", checks, error.message);
        throw error;
      });
      signal.throwIfAborted();
      return { diff, checks, ...evidence };
    },
  };
}
