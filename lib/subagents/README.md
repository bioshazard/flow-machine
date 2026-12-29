# Subagents

[The runtime](runtime.ts) owns scheduling, cancellation, context snapshots and
workspace lifetime. It imports nothing. The host supplies two outbound ports
and a profile registry to `createSubagents`.

| Port | Contract | Supplied adapter |
| --- | --- | --- |
| `workspaces.modes` and `workspaces.resolve(profile, requested?)` | Advertise available modes, select defaults and reject invalid requests before acquisition. | [Git](adapters/git.ts) |
| `workspaces.open(mode, id, signal)` | Lease a workspace. Its `finish()` releases it and may return an artifact. | [Git](adapters/git.ts) |
| `execute(child)` | Run one task with the resolved profile, history, workspace and cancellation signal. | [Pi Agent Core](adapters/pi.ts) |

The [example composition](../../examples/subagents/profiles.ts) wires those
ports to Git, Codex and three profiles. Swap either port independently. For
instance, an in-memory workspace and a deterministic executor can exercise the
same [XState machine](../../examples/subagents/machine.ts) offline.

## Dispatch

Given a configured runtime, use `spawn` to await a result or `start` to keep
a handle. The following snippet assumes a Pi conversation named `history`.

```ts
const run = runtime.start({
  agent: "worker",
  task: "Implement the behavior we just discussed.",
  context: "fork",
  workspace: "worktree",
}, { history, signal, onReport: report => console.log(report) });

console.log(run.id, run.status);
const result = await run.done;
if (result.handoff) console.log(result.handoff);
if (result.status === "succeeded") console.log(result.output);
else console.error(result.error);
```

- `fresh` drops history. `fork` requires a structured-cloneable snapshot,
  copied when the child is queued. Neither mode implies a workspace choice.
- The workspace adapter owns policy. Git defaults readers to `shared` and
  requires a `worktree` for profiles declaring `writes: true`. Other adapters
  can use their own modes and rules. The executor binds capabilities to the lease.
- Pass `onStart(id)` to synchronously persist a child ID before workspace
  acquisition. A thrown error prevents execution. The [Git adapter](adapters/git.ts)
  records a lease and atomically publishes a patch before removing its
  worktree. After acquiring exclusive ownership of an interrupted run, call
  `recoverGit({ repo }, id)` with the original state paths to salvage its work.
- Pass `onReport` to grant a child a callback. The runtime attaches its own
  child ID and profile name. The child chooses a message and delivery mode,
  with no address or access to other agents.
- The FIFO admits four children by default. Set `maxConcurrent` per runtime.
  Call `run.cancel()` or abort the supplied signal. A queued child exits
  immediately. Running executors must cooperate with cancellation.
- Every acquired lease finishes before its slot is released. A cancelled or
  failed task can still return a handoff. Capture errors surface as failures.

## Other callers

- [XState](adapters/xstate.ts) invokes `subagentActor(runtime)` with
  `{ task, history?, onReport? }`. Stopping the actor signals cancellation. The result
  carries a status, so branch on `event.output.status` in `onDone`.
- [Pi](adapters/pi.ts) accepts
  `tools: snapshot => [subagentTool(runtime, snapshot)]`. A single call
  submits one to eight independent tasks, returning results in input order.
  The model can choose a registered agent, task, context and workspace.
  The host selects the tools, model and output schema. Programmatic tasks can
  override profile defaults with `model` and `outputSchema`.

## Parent callbacks

Pass the second argument of the Pi tools factory to enable callbacks and
background delegation.

```ts
tools: (snapshot, parent) => [subagentTool(runtime, snapshot, parent)]
```

The child gets `report_parent({ message, delivery })`. The Pi adapter wraps
the report as attributed data and routes it to the same parent conversation.
`steer` uses Agent Core's steering queue at the next turn boundary.
`queue` (the default) uses its follow-up queue when the parent would stop.
Neither interrupts a running tool. A foreground delegation blocks the parent
until all child results return.

With `background: true`, the tool returns child IDs immediately. Each final
result, including failures and handoffs, arrives as a follow-up. An idle
parent wakes on incoming messages until its children settle. Cancellation
and timeout propagate through the request and wait for lease cleanup.
A background run lives within that request and ends with the process.

The optional fourth argument of `subagentTool` observes dispatch, report and
result events. [The delegation example](../../examples/subagents/delegate.ts)
combines these with per-turn usage from the parent and children.

A Pi fork includes user messages, assistant text and completed tool exchanges.
It omits system instructions, tool definitions, thinking, internal tool details
and outstanding calls. Child profiles supply their own instructions and tools.
Visible history can contain sensitive data and costs context tokens. Use
`fresh` when the child only needs its assignment.
