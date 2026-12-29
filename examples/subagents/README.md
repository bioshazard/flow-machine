# Subagents

Can the same workers run under explicit XState control and model-directed
delegation? Both paths use the [same runtime](../../lib/subagents/README.md).
Each child reports to the parent. There is no peer messaging or recursive
delegation in these profiles.

From the root of a trusted Git repository, use the [existing Pi Codex
login](../../docs/t3.md#authentication). These commands assume this project
is the current repository.

```sh
bun examples/subagents/cli.ts scout "Where is the Codex model selected?"
bun examples/subagents/cli.ts reviewer "Check the auth tests for missing cases."
bun examples/subagents/cli.ts audit "Review the credential refresh path."
bun examples/subagents/cli.ts worker "Add a test for an unknown Codex model."
bun examples/subagents/cli.ts delegate "Fork a scout to map authentication and send a fresh reviewer to inspect lib/auth.ts."
```

[The profiles](profiles.ts) bind tools to a checkout and require a validated
`{ summary, files }` report. Scouts and reviewers can list, read and search.
Workers can also write, edit and run a named `git diff --check` check.
That check covers changes to tracked files. It does not run the test suite.

[The audit machine](machine.ts) uses parallel XState regions and waits for
both reports. `delegate` lets a Pi parent choose tasks through the
`subagent` tool. The CLI prints both the parent's answer and the actual child
results, including patch paths. A fork copies the current Pi conversation
including any restored parent history. It has no access to an editor's chat history.
The example runs up to three children at once, with a 60-second Pi timeout
per child and a 180-second timeout for the delegating parent.

## Background reports and saved conversations

```sh
bun examples/subagents/cli.ts delegate --progress --save \
  "Send a background scout to inspect lib/auth.ts. Ask it to call report_parent with delivery steer if it finds a blocker."
bun examples/subagents/cli.ts runs
bun examples/subagents/cli.ts show "$id"
bun examples/subagents/cli.ts resume "$id" "Which finding would you investigate first?"
```

Use the returned `run` ID for `$id`. The model chooses whether to request
background execution. The parent can keep working, then receive progress and
the final result from each child. A child can `steer` the next parent turn
or `queue` a follow-up for when the parent would otherwise stop. Both wait
for running tools to finish.

`--progress` streams JSON events to stderr. The final JSON on stdout includes
the answer, child results and token totals per participant for this invocation.
Provider totals include cache counts where reported. Forked or restored
history counts only when processed by a new model request.

`--save` opts into [SQLite storage](journal.ts) under
`$XDG_STATE_HOME/pi-xstate/history` (default `~/.local/state/pi-xstate/history`).
Saved prompts, reports, results and the visible parent conversation can
contain private project data. Runs are scoped by the repository's absolute
path. `resume` creates a new saved run linked to a completed parent. It
restores the conversation without replaying prior calls.

### Recovering a saved run

The journal checkpoints the visible parent conversation at each turn.
After the owning process exits, use the original repository and state paths.

```sh
bun examples/subagents/cli.ts recover "$id"
bun examples/subagents/cli.ts resume "$id" "Inspect the interrupted work and summarize what remains."
```

Recovery checks the local PID, preserves completed results, and marks missing
children interrupted. It looks for partial edits and already published Git
patches by child ID. It adds the reconciled records to the parent checkpoint
without contacting a model. Repeating recovery is safe. A later `resume`
is a fresh model request with that history. It cannot restore the previous
model's in-flight computation. Unsaved runs and older interrupted runs
without checkpoints have no automatic recovery. Use `show` for saved events.

## Reviewing edits

Shared readers see the current checkout. A worker starts from committed
`HEAD` in a detached worktree. It cannot see staged or unstaged edits in the
parent checkout. Forking changes conversation history only.

Git captures tracked changes and non-ignored new files in a binary-capable
patch. A nonempty patch produces `handoff.base`, `handoff.patch` and
`handoff.bytes`, even if the child failed partway through. Inspect the
returned path before applying anything.

```sh
git apply --stat "$patch"
git apply --check "$patch"
```

The CLI never applies a patch or commits changes. Worktrees are removed
after capture. Patches remain under `$XDG_STATE_HOME/pi-xstate/runs`
(default `~/.local/state/pi-xstate/runs`) until you delete them. Capture
failures report a recovery directory. After a hard kill, check
`git worktree list` for unfinished work.

Worktrees isolate file edits. They share Git storage and host permissions.
Use trusted repositories and review any checks you register. The example
offers no arbitrary shell tool. Repository text and forked messages can be
sent to the configured model.
