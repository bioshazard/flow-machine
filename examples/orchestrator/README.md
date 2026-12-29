# Deliveries from the granularity gradient

Run this from the root of a trusted Git repository with a commit. Use the same
`PI_PROJECT`, `PI_GRADIENT_DB` and `XDG_STATE_HOME` as the
[gradient CLI](../granularity-gradient/README.md). The default project is
`default`. Set an explicit project per repository when sharing a database.

```sh
bun examples/granularity-gradient/cli.ts ready
bun examples/orchestrator/cli.ts run
bun examples/orchestrator/cli.ts runs
bun examples/orchestrator/cli.ts show "$id"
```

## Pin a release

Both `run` and `supervise` use [the same factory](factory.ts). Each batch
is one Flow Machine Process. A single delivery uses a batch of size one. By
default the CLI snapshots the [local definition](definition.ts). To name
a release, choose an unused label in the gradient database.

```sh
release=examples/orchestrator/release.ts
file=$(mktemp)
bun "$release" definition > "$file"
id=$(bun "$release" publish "$file" | jq -r .id)
bun "$release" move production 0 "$id" "First local release"
bun examples/orchestrator/cli.ts supervise --label production --request order-001
bun examples/orchestrator/cli.ts trace "$batch_id"
```

A request key is scoped to this repository and project. Retrying it with
the same target returns or continues the original batch and limits. Labels
are shared across projects in one database. See [Flow Machine](../../lib/runshape/README.md)
for the offline comparison, release evidence and rollback.

## Let the worker request a skill

If a trusted project has a skill named `ids` under `.agents/skills/` or
`.pi/skills/`, you can let the worker decide when to read it. Run these
commands from this repository after [installing Pi discovery](../../lib/runshape/resources.md#preview-and-capture-workspace-instructions).

```sh
d=$(mktemp -d)
bun examples/orchestrator/release.ts definition --skill-reader > "$d/base.json"
bun scripts/compose.ts "$d/base.json" implement \\
  --discover ./project --available-skill ids > "$d/worker.json"
bun examples/orchestrator/release.ts publish "$d/worker.json"
```

`--skill-reader` grants `load_skill` to the worker. The model initially sees
the skill name and description. Each lookup returns the pinned text and
spends one of the worker's tool calls. The reader accepts only names in
this harness's available catalog. The reviewer stays tool-free.
Use `--skill ids` for instructions the worker must receive every time.
Unattended workers cannot activate manual skills.

## Supervise a batch

```sh
bun examples/orchestrator/cli.ts supervise --max-items 3 --max-tokens 30000
bun examples/orchestrator/cli.ts batches
bun examples/orchestrator/cli.ts supervise --resume "$batch_id"
```

The [supervisor](supervisor.ts) invokes the existing delivery machine as an
XState child actor. It reads the current gradient before each claim and after
each delivery. Only a reviewed item permits another claim. The next claim
uses the latest priority order. The loop neither promotes coarse items nor
runs the planner. Its final report includes the remaining gradient gaps.

- The default hard limit is three items. Both limits take positive integers.
- The optional token threshold sums provider-reported worker and reviewer
  usage. It is checked **between deliveries**. A single delivery can exceed
  it. Recovery finishes an existing claim before considering the next item.
- `item_limit`, `token_limit` and `no_ready_item` end the batch normally.
  `blocked`, `changes_requested` and `stale` stop immediately with exit code
  1. The supervisor never automatically retries a rejected item.
- [SQLite](batches.ts) links the claim to its batch in one transaction and
  records reported usage per turn. Use the batch ID printed on stderr to
  resume an interrupted batch with the original limits. An interrupted
  provider call may have unreported usage. A finished batch returns its
  saved report. The single-delivery commands below use delivery IDs.

**Choose independent items.** Every worker starts from the same commit,
pinned when the batch starts. Earlier patches remain separate, so later workers cannot see those
changes until someone integrates them. Two independent reviews do not
establish that the patches work together.

## Which nodes need a model?

| Node | Executor and instructions |
| --- | --- |
| Optional planning | `PI_PLANNER_MODEL` runs the [gradient skill](../granularity-gradient/SKILL.md) only on `maintain`. Refine near-term scope, preserve intent and leave unresolved questions coarse. |
| Assess, budget, claim and route | XState and the store read priority and state, enforce budgets and select one ready item. |
| Work | `PI_WORKER_MODEL` runs one fresh Pi subagent in an isolated worktree. Inspect files, implement only the item, check whitespace and return `candidate` or `blocked`. Partial work on a blocker is retained for inspection. |
| Check patch | Git checks the candidate against its pinned base using a temporary index. |
| Review | `PI_REVIEWER_MODEL` runs a fresh, tool-free Pi request. It gets the item and diff, without the worker's narrative. Return a verdict with evidence for each criterion in order. |
| Verify, publish and recover | Host code checks evidence, artifact integrity and revision, commits the outcome or reconciles a prior claim. |

The [worker prompt](roles.ts), [worker gate](worker.ts) and [Pi adapter](agents.ts)
live outside the machines. The [reviewer](../reviewer/index.ts) also powers
[standalone patch review](../review/README.md). Both graphs can pin the same
reviewer or adopt new versions independently. Each role defaults to `PI_MODEL`, then `gpt-6.2-sol`. Set the
role variables to model IDs available through the host Pi Codex login.
A resume keeps the original model IDs, prompts and permissions. The worker has file tools
and a named whitespace check. Its harness pins a digest of the host's write setting
and named commands. A missing or different digest stops delivery before a claim.
The worker has no delegation tool. The reviewer has
no worker history, filesystem tools or authority to publish. No peer
messaging or scout call is required.

## One delivery

The [XState machine](machine.ts) behind `run` handles one item per invocation. It picks
the first active `ready` item in priority order with acceptance criteria.
An empty or coarse backlog yields `no_ready_item` without a model call or
seed data. The planner remains a separate, optional step.

1. [SQLite](sqlite.ts) claims the item and pins the backlog revision.
   One unfinished delivery can own a project at a time.
2. [The worker adapter](agents.ts) records a child ID before acquiring a
   detached worktree at the pinned base. It uses the same restricted file
   tools as the subagents example. Dirty parent edits stay in the parent.
3. Git checks the captured patch against the pinned base using a private
   index. A fresh Pi reviewer gets the full text diff and the criteria.
   It has no tools or worker history. Review is static and cannot establish
   test results. Binary patches and patches over 64,000 bytes require manual
   review. A failed preflight or provider error pauses the delivery.
4. XState requires approval and a positive check with evidence for every
   criterion. The host rechecks the patch digest before publishing. SQLite saves the decision and backlog change atomically.

| Outcome | Effect |
| --- | --- |
| `reviewed` | The item leaves the active queue. Its `delivery` points to the review, patch path, base and SHA-256 digest. |
| `changes_requested` | The reviewer rejected the change or provided insufficient evidence. The item stays active. |
| `blocked` | No usable output, worker failure or explicit stop. Any saved work remains inspectable. |
| `stale` | The project revision changed. The orchestrator preserves the new backlog and records the attempt. |

`reviewed` means a candidate patch is ready for integration. The CLI never
applies, commits or pushes it. Inspect `work.artifact.patch` and compare
its hash to the recorded digest before using it. Run relevant tests before
integration. Non-approved attempts exit with code 1. A new `run` can
retry an active item after its prior attempt has closed.

## Restart after interruption

```sh
bun examples/orchestrator/cli.ts runs
bun examples/orchestrator/cli.ts resume "$id"
```

Use the same machine, repository and state paths. `resume` returns a finished
delivery unchanged. After a process crash, the SQLite adapter checks the
old PID and takes ownership in a short transaction. A live owner blocks
takeover. Local PIDs do not coordinate multiple hosts.

- Before a worker ID was recorded, nothing was dispatched. Execution may start.
- With a worker ID and no recorded result, recovery captures any remaining
  edits or reuses the published patch. The worker is never launched again.
  The outcome is `blocked` because the worker never durably declared
  the edit ready for review. Inspect any partial patch manually.
- With a saved candidate but no verdict, only read-only review repeats. With a saved
  verdict, resume goes straight to the guarded backlog update.

If a paused attempt cannot continue, inspect its work and use
`bun examples/orchestrator/cli.ts stop "$id"` to release the project.
This leaves the backlog and artifacts intact. For an interrupted worktree
setup or capture failure, inspect `git worktree list` and the directory
reported by Git before removing anything. Recovery assumes durable local storage. An older delivery without a release
pin needs its original checkout for recovery.
