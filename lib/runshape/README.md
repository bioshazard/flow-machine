# Flow Machine SDK

The library keeps its original `lib/runshape` import paths and SQLite names.
See the [SDK v1 design](../../docs/sdk-v1.md) for proposed changes and the
evidence we want from a second method before expanding the API.

The application supplies the executable graph, validators, gates and agent
executor. The [Flow Machine runtime](sdk/index.ts) checks the bindings against
the pinned release and enforces limits as each job runs. The
[project vision](../../VISION.md) follows a step from Pi to XState.
The [invariants](../../INVARIANTS.md) describe which guarantees belong to
the SDK and which depend on the host.

A composition binds the named slots in a graph to harnesses. In the
[delivery factory](../../examples/orchestrator/definition.ts), `implement`
and `review` each get a model, instructions, skill text, contracts, a gate,
capabilities and limits. The registry stores each harness once and binds
each slot to its digest. Exported compositions include the complete
configuration. Source filenames and revisions are separate provenance.

A process selects one release once. Its pin records the composition digest,
label revision or experimental assignment, and snapshot ID. Each delivery
or restart creates a bounded root trace with its own run ID and a link to
the previous run. The application checkpoints jobs before continuing.

## Who waits for a step?

The graph names the steps that can outlive the current reply. A step may
be a single harness invocation or a whole workflow branch. For example,
[Wayfinder](../../wayfinder/release.ts) pins
`execution: { research: "background", build: "background" }` on its graph.
`executionLifetime(graph, step)` defaults to `"foreground"`. Changing this
choice versions the composition and preserves the individual harnesses.

Use one [execution scope](sdk/execution.ts) per independently controlled
step. Its `run` returns the result unless the workflow calls
`control.started()` to accept background work. At that point the caller
receives `undefined`, and the scope reports completion through its observer.
Validate permissions first. A scope can request a pause at the workflow's
next safe checkpoint or abort the step and await cleanup.

The state machine still decides when a result is required. A build can
run while the operator asks a question. Integration still waits for a
checked candidate, and review still waits for verification. The session
owner must stop its scopes on close. See the [lifetime tests](sdk/execution.test.ts).

## The harness completion contract

The [completion invariant](../../VISION.md#the-harness-completion-invariant)
applies to a harness invocation. An invocation can span many model turns
and tool calls. A workflow run can contain many invocations.

1. Define the result the next state needs. Pin the executor's `output`
   contract, the `gate` and the slot's `result` contract with the harness.
2. The [SDK](sdk/index.ts) validates the executor output, runs the gate
   with the original input and captured artifact IDs, then validates the
   gate result. Only a `completed` receipt has a `value`. A valid value can
   say `blocked` or request a human decision.
3. Return that value, or a typed workflow outcome derived from it, from
   the invoking actor. XState delivers it as `event.output` in `onDone`.
   Route `failed`, `cancelled` and `exhausted` receipts explicitly or reject
   the actor and handle the error. Never infer success from the last message.

### When a tool or artifact is required

Specify what counts as evidence. For a required project check, the host
can record which command ran, the commit it checked and whether it passed.
Granting the tool, observing an attempt or receiving a model's claim of
success cannot establish that the check passed. The application must
supply that evidence to the gate or verify it in a workflow step before
advancing.

A future workflow could require a final tool call. If the evidence is
missing, it could explicitly run an authorized, safe-to-repeat check or
request a bounded retry, then verify the outcome. The SDK does not force
a final call today. Keep a missing requirement visible as a blocker or
failure until it is satisfied.

**Regression check for a new slot.** Hold the prose constant and change
the evidence. Does the machine take the right branch? Try malformed output,
missing evidence and a valid negative result. See the [review routing
test](../../examples/review/run.test.ts) and [SDK contract tests](sdk/session.test.ts).

## Version model settings with the harness

A workflow can ask for a model by size. The author pins the requested
size in each harness. The consumer maps each size to a model ID or to a
profile with an optional reasoning level. Teams can give profiles their own
names and use different providers for the same release.

```ts
// When authoring the release, before computing its ID
composition.bindings.review.model = modelSize("large");

// When running the pinned release
const profiles = {
  careful: { model: "zai/glm-5.4", reasoning: "high" },
  fast: "zai/glm-5.3-flash",
} as const;
const openSession = bindGraph(composition, bindings);
const session = openSession({
  pin, composition, emit,
  modelSizes: { large: profiles.careful, medium: "zai/glm-5.3", small: profiles.fast },
});
```

`modelSize` comes from [core](core/index.ts). `modelSize("oracle")` is
shorthand for `modelSize("large")` and produces the same release ID.
Supply all three sizes, even if they share a model. The SDK snapshots the
mapping for that session and includes it in the environment digest. Each
invocation records the resolved ID and any requested reasoning level in
`harness.start` and passes them to the executor. The host must support the
chosen provider. A size request skips the interactive model selector below.

An explicit harness `reasoning` level (including `"off"`) overrides the
profile default. Omit both to leave reasoning to the provider. Changing a
harness level changes the composition ID. Changing a profile default changes
only the environment digest. Choose a level the selected model supports.

For structured Codex requests, `promptCache: "process"` gives Pi a stable
session ID derived from the process pin. Pi uses it as the cache key and
can reuse the WebSocket. Plain WebSocket transport sends the full input
each time without continuing a previous response. The key itself carries
no conversation, tools or permissions. The host separately decides which
accepted messages to replay. A new workflow process gets another key.
Cache hits depend on the provider and the exact prefix. The Wayfinder adapter
releases its Pi session resources when the effort closes.
Other executors can read `hooks.promptCacheKey` if their provider supports it.

Pi reports `turn.tokens` for budget enforcement. When available,
`turn.breakdown` records uncached `input`, `cacheRead`, `cacheWrite` and
`output` including reasoning. Sum the categories across calls before computing
a cache hit rate. Older traces without a breakdown have unknown cache use.
See the [Wayfinder experiment](../../wayfinder/tuning.md) and
[why the successful PStack draft reused less input](../../wayfinder/pstack-case-study.md#why-did-the-successful-draft-reuse-less-input).

An executor can pass `{ used, size }` as the third argument to `hooks.turn`.
When measured, `turn.contextUsed` and `turn.contextSize` describe the
last call’s occupancy and the model’s capacity in tokens. Pi includes
cached input in occupancy. Take the latest pair per session. Summing
these readings would count repeated context many times.
The [activity projection](../flow-activity.ts) routes each reading to
its owning session for ACP v2.

For worker tools, an adapter can pass `{ title, input }` as the third
argument to `hooks.tool` and a short report as the third argument to
the returned completion function. The SDK passes those optional values
to `emit(event, display)` separately. Persist only `event`. The adapter
must choose fields safe for the client to retain. See the
[Wayfinder worker](../../wayfinder/adapters/pi/activity.ts) for an example.

## Evaluate a change

Start with a task and a check you trust. Keep the starting files, user
inputs, model and check fixed. Publish two compositions and compare the
harness IDs to confirm what changed. Run both on fresh copies of the task.

The [evaluation package](eval/index.ts) reads data offline. It needs
neither a model login nor a running machine. For each attempt, pass the
ordered SDK events from one process, including its retries and resumes.

```ts
import { measureTrace, summarizeAttempts } from "./lib/runshape/eval/index.ts";

const attempts = trials.map(trial => {
  const { jobs, ...usage } = measureTrace(trial.events);
  return {
    ...usage, workload: trial.workload, verifier: trial.verifier,
    model: trial.model, graph: trial.graph, composition: trial.composition,
    verified: trial.passedIndependentChecks,
  };
});
const groups = summarizeAttempts(attempts);
```

`jobs` attributes turns, cache reads and tool outcomes to each invocation.
Root totals cross-check the turns. Missing token breakdowns and interrupted
traces raise errors. Keep those attempts visible as unmeasured and investigate
before comparing costs.

Read four numbers together for each job, attempt and comparison group.

| Field | What it tells you | Across calls |
| --- | --- | --- |
| `peakContext` | How much context the largest request used, including cached tokens | Maximum |
| `input` | How much fresh input the provider processed | Sum |
| `cacheRead` | How much input came from cache | Sum |
| `output` | How much the model generated | Sum |

`tokens` counts fresh input, cache reads, cache writes (`cacheWrite`) and
output. By default the harness charges all four against `limits.tokens`.
Set `limits.tokenAccounting` to `"exclude-cache-reads"` to charge only
fresh input, cache writes and output. The host must permit that setting.
It changes the harness ID and adds `budgetTokens` to `harness.end`.
An absent breakdown or one that does not sum to the reported total
earns no discount. Invalid counts still fail validation.

Use the full traffic for cost estimates and window measurements. The
[PStack worker](../../wayfinder/pstack-case-study.md#what-did-the-token-limit-measure)
illustrates how different these numbers can be.

Use `sumUsage` to combine independent measurements. A missing or invalid
window reading on any call makes the peak `null`, including for older
traces that recorded only spend. A job with zero calls has no effect on
the peak. The live session gauge shows the most recent reading.

Use immutable IDs for the workload, graph, composition and verifier. Each
group retains the spend of failed attempts. Its `perVerified` divides that
spend plus successful runs by verified outcomes, or returns `null` when
none passed. The peak stays in `totals` and is never divided by the
number of successes. Historical measurements without a verifier ID stay separate
from identified verifiers. Your application owns the fixture and verdict.
See the [Wayfinder runner](../../wayfinder/test/compare.ts) and
[case study](../../wayfinder/case-study.md).

When the order of events matters, use [`verificationReport`](eval/verification.ts).
Pass the expected outcome for each scenario and one execution result per
scenario. Every result must identify the same verifier, graph, composition
and environment. A wrong outcome or a deviation rejects the candidate.
Missing or mixed evidence yields no decision. [Stately Wayfinder](../../stately-wayfinder/README.md)
shows how a build can pass every project check and still violate the
operator's instruction to save the plan.

## Reuse a reviewer

Start with a patch and an acceptance criterion. In delivery, a worker
produces the patch. In [standalone review](../../examples/review/README.md),
you supply it. The [reviewer](../../examples/reviewer/index.ts) sees the
same input either way. Its gate checks for evidence for each criterion.

Run `bun examples/orchestrator/reviewer-rollout.ts` from the repo root to
[try a reviewer upgrade](../../examples/orchestrator/reviewer-rollout.ts) offline.
The scripted worker writes `7` for `007`. Reviewer A checks for digits.
Reviewer B adds one instruction to compare the exact ID. Try B on the
captured patch in standalone review, then evaluate B in delivery before
moving the delivery label. The batch opened before promotion still runs
A when resumed. A fresh batch runs B. Add `--json` to see the harness IDs
and input digests from both graphs' execution traces.

### Publish a reviewer by hand

Try this offline from the repo root. Publish one reviewer to a local
SQLite catalog. The publication command prints the same ID the SDK
records when it runs that reviewer.

```sh
d=$(mktemp -d)
bun examples/orchestrator/release.ts definition > "$d/delivery.json"
bun examples/review/cli.ts definition > "$d/patch.json"
echo 'Call out any change that could drop leading zeroes.' > "$d/AGENTS.md"
bun scripts/compose.ts "$d/patch.json" review --agents "$d/AGENTS.md" --extract > "$d/reviewer.json"
catalog="$d/team.sqlite"
id=$(bun scripts/harness.ts publish "$catalog" "$d/reviewer.json" "team/reviewer-v2")
bun scripts/harness.ts show "$catalog" "$id" | jq '{id,sources}'
```

Bind that exact version in both graphs. Each command produces a portable
release file and can run independently.

```sh
bun scripts/compose.ts "$d/patch.json" review --catalog "$catalog" --use "$id" > "$d/patch-v2.json"
bun scripts/compose.ts "$d/delivery.json" review --catalog "$catalog" --use "$id" > "$d/delivery-v2.json"
jq -s 'map(.bindings.review) | unique | length' "$d/"*-v2.json  # 1
```

`harnessId(h)` hashes the complete harness, including the fingerprint
of its gate. The graph has its own fingerprint. Editing a supervisor
changes the delivery release while leaving the reviewer ID alone.
The [composition CLI](../../scripts/compose.ts) verifies matching input,
output, result, gate and resource digests. The target host checks the graph and
grants when publishing or loading the result. To derive another version,
start with `--use FILE`, apply edits and publish the new harness.
Selecting a digest requires the exact published content.

### What the registry keeps

Use `publishHarness(harness, source)` and `loadHarness(id)` on the
[registry](core/registry.ts) for independent releases. Publishing a
composition also stores its harnesses in the same transaction. The
registry verifies every referenced harness and the resolved composition
before returning it. The older embedded records keep their original IDs.

**Compatibility.** This registry reads both embedded records and the
new digest references. The 0.19.0 reader only understands embedded records.
Keep the matching checkout and Bun version for pinned deliveries. Use
separate databases when running both versions side by side.

The author's catalog is needed only to build the export. A running project
uses its own registry and compatible host code. A missing or damaged
dependency in that registry fails verification. Publishing another version
doesn't move a label or change a running process.

Run `bun test scripts/harness-graphs.test.ts` to see both graphs use the
published ID after the authoring catalog is removed. The test uses a
scripted Pi provider and a temporary Git repository.

## Compose a system prompt

Give the standalone reviewer a project rule and a skill in a new
release. These files are local to the example.

```sh
d=$(mktemp -d)
bun examples/review/cli.ts definition > "$d/base.json"
echo 'Account IDs are strings.' > "$d/AGENTS.md"
echo 'Check each exported ID against its source, including leading zeroes.' > "$d/SKILL.md"
bun scripts/compose.ts "$d/base.json" review \
  --agents "$d/AGENTS.md" --skill "$d/SKILL.md" > "$d/release.json"
```

The [prompt builder](core/prompt.ts) renders these layers in order.

1. Project guidance. Repeat `--agents FILE` from broadest to most specific.
   Choose the [AGENTS.md](https://developers.openai.com/codex/guides/agents-md/)
   files explicitly, so a user's home directory cannot change the release.
2. Existing skill text, followed by each injected `--skill` in order.
   [`npx skills add`](https://github.com/vercel-labs/skills/blob/main/docs/commands.md)
   can install skills before composition. For example, run
   `npx skills add ./trusted-skills --skill interview -a codex` with a local
   collection containing that skill. Then `--skill interview` reads
   `.agents/skills/interview/SKILL.md` from the current directory.
   An explicit path ending in `SKILL.md` also works for vendored skills.
3. Role instructions, including any local overrides.

Only the selected text is embedded. Review it as trusted system instructions.
Companion scripts, linked files and tool grants stay outside the import.
Changing a file or updating an installed skill takes effect when you
rebuild from the base definition and adopt the new version.

To have Pi find project guidance and installed skills, use
[`--discover ROOT`](resources.md#preview-and-capture-workspace-instructions).
Preview the list first, then add `--inherit` for project guidance and
`--skill NAME` for each skill you want to inject on every invocation.
For occasional instructions, [choose who activates a pinned skill](resources.md#when-a-skill-reaches-the-model).
Use `--available-skill NAME` for model lookup through a granted tool or
`--manual-skill NAME` when your host supports a person choosing a skill.
The standalone reviewer accepts injected skills only.

## Version a prompt

The [design](../../VISION.md#from-a-model-call-to-a-workflow) extends
Phoenix's idea of versioning a model call. A **recipe** records the model
policy, tool references, output contract and ordered references to the
text that forms the system prompt. A **component** is one piece of that
text or a tool definition. Two roles can use the same guidance while keeping their own skills
and instructions.

Add a rule to the reviewer and leave the worker alone. This example
uses Bun and jq. It runs offline and leaves the default release alone.

```sh
d=$(mktemp -d)
bun examples/orchestrator/release.ts definition > "$d/base.json"
bun scripts/prompts.ts capture "$d/base.json" review "$d/review.json"
cat "$d/review.json"

echo 'Compare IDs as text, including leading zeroes.' > "$d/ids.md"
skill=$(bun scripts/prompts.ts put "$d" "$d/ids.md")
jq --arg skill "$skill" '.skills += [$skill]' "$d/review.json" > "$d/review-v2.json"

bun scripts/compose.ts "$d/base.json" review --recipe "$d/review-v2.json" > "$d/release.json"
jq '.bindings.review.skills[-1]' "$d/release.json"
```

Keep the recipe files and their adjacent `components/` directory together
in Git. `capture` records an existing role's prompt in a new file and
prints its prompt ID. `put` stores a file's text and prints its component
ID. A text component's filename is the hex part of that ID followed by
`.md`. To revise a text component, edit
its source, run `put` again and replace the reference in each recipe
that should adopt it. Leave old components intact.

The [resolver](prompts/index.ts) checks the IDs and embeds the exact text.
It preserves the slot's output contract and model selection policy. You
can change a fixed model ID and request a subset of the base tools.
The [delivery host](../../examples/orchestrator/definition.ts) requires at
least one editing tool and enough budget to call it.

When combining options, `--use FILE` selects a compatible harness first,
`--recipe` replaces its prompt, `--policy` narrows its grants,
`--context` selects history and optional project data, and
guidance and skill flags append the selected resources.
The final harness contains no paths or unresolved IDs for the text.
Capturing it again reproduces the prompt version from the release alone.
Two builds with identical resolved content have the same identity even
when their source directories differ.

## Version tools and permissions

The delivery worker can both replace whole files with `write` and change
one exact match with `edit`. Suppose a team wants to keep only the more
precise editing operation. It also wants the model to read a file first.
Those are two different changes.

1. Reword the `edit` description. The model sees new guidance. The host
   still accepts the same arguments, and reading first remains a suggestion.
2. Remove `write` from the policy. The model loses that tool and the SDK
   rejects attempts to call it. The policy also sets the total call budget.

Capture the existing prompt and policy. Each command prints its own ID.

```sh
d=$(mktemp -d)
bun examples/orchestrator/release.ts definition > "$d/base.json"
bun scripts/prompts.ts capture "$d/base.json" implement "$d/worker.json"
bun scripts/prompts.ts policy "$d/base.json" implement "$d/grants.json"
```

Save a revised definition under `components/<digest>.json` and adopt
its ID in a copy of the worker recipe.

```sh
jq '.bindings.implement.tools[] | select(.name=="edit") | .description="Replace one unique match. Read the file first."' "$d/base.json" > "$d/edit.json"
id=$(bun scripts/prompts.ts tool "$d" "$d/edit.json")
jq --arg id "$id" '(.tools[] | select(.name=="edit") | .id) = $id' "$d/worker.json" > "$d/worker-v2.json"
```

Keep the inspection and check tools, remove `write`, and limit the
worker to 12 calls. Build a self-contained release.

```sh
jq '.tools -= ["write"] | .toolCalls = 12' "$d/grants.json" > "$d/edit-only.json"
bun scripts/compose.ts "$d/base.json" implement \
  --recipe "$d/worker-v2.json" --policy "$d/edit-only.json" > "$d/release.json"
```

Policies contain allowed tool names, allowed delegate names and a call
limit. A policy can only narrow the selected harness. The host checks
the resulting release independently, including the exact argument schema
for each tool and any required capabilities. The release contains data.
Executable functions, credentials and access to a particular worktree
stay in the host.

The [capability functions](core/capabilities.ts) derive a policy ID from
the permission sets and call limit. Changing their order leaves the ID
alone. Tool presentation order belongs to the prompt. Removing a tool
changes both the effective prompt and the policy.

**Compatibility.** Releases through 0.17.0 used tool names alone.
Regenerate tool-bearing definitions and recipes with the new host.
Keep the original checkout and Bun version for existing pinned projects.

## Version context

A [context policy](core/context.ts) answers two questions. **Inheritance**
selects the conversation history available to the executor. **Projection**
selects optional sections of live data that the host adds to this turn.
The policy ID covers those choices. The actual messages, map and brief
belong to a run.

| Inheritance | What the executor receives |
| --- | --- |
| `fresh` | The current request. Delivery and standalone review use this mode. |
| `fork` | A supplied conversation snapshot. Pi drops incomplete tool exchanges. |
| `session` | A host-managed conversation. Wayfinder uses this by default for the interview. |

Inspect the standalone reviewer's policy with Bun.

```sh
d=$(mktemp -d)
bun examples/review/cli.ts definition > "$d/base.json"
bun scripts/prompts.ts context "$d/base.json" review "$d/context.json"
cat "$d/context.json"
```

The reviewer starts with `{"inheritance":"fresh","projection":[]}`.
It gets the task and patch directly. The authoring command can narrow a
more permissive policy with `--context FILE`. The [policy tests](core/context.test.ts)
show how to drop inherited history or a section of project data.
For a workflow that selects a different set of fields for each job, see
the [Wayfinder release](../../wayfinder/release.ts).

The host defines available sections. A policy or an imported harness
can drop sections, and a fork can start fresh. Neither can add history,
switch into or out of a managed session, or select arbitrary project fields.

## Interactive sessions

A harness can pin an exact ID, [request a size](#version-model-settings-with-the-harness),
or let the user choose with `model: { selection: "user" }`. For the last option, bind a `model(context)`
function that reads the active selection. The SDK records that ID in
`harness.start` and passes it to the executor. The release continues to
identify the selection policy across model changes.

With `context: "session"`, the host executor maintains the conversation
across invocations. Close each bounded run before waiting for human input.
The Pi Agent Core adapter supports `fresh` and `fork` only.

## Compare and promote offline

A release passes the original check and loses leading zeroes on a case
added later. Start on the version that preserves identifiers. Promote the
simpler version after testing `42`, then add `007` and use the failing
evaluation to roll back. Both reviewers approve the faulty patch. The
evaluator applies it to a clean Git index and compares the actual bytes.

Run from the repo root with Bun, Git and jq. This uses a scripted model
and a temporary SQLite catalog.

```sh
(
  set -e
  d=$(mktemp -d)
  export PI_GRADIENT_DB="$d/registry.sqlite"
  release=examples/orchestrator/release.ts
  experiment=examples/orchestrator/experiment.ts
  bun "$experiment" --plain-only > "$d/initial.json"
  jq '.candidate.composition' "$d/initial.json" > "$d/safe.json"
  jq '.control.composition' "$d/initial.json" > "$d/simple.json"
  jq '.control.evidence' "$d/initial.json" > "$d/pass.json"
  safe=$(bun "$release" publish "$d/safe.json" | jq -r .id)
  simple=$(bun "$release" publish "$d/simple.json" | jq -r .id)
  bun "$release" move demo 0 "$safe" "Preserve identifiers"
  bun "$release" move demo 1 "$simple" "Passed the original fixture" "$d/pass.json"

  bun "$experiment" > "$d/expanded.json"
  jq '.control.trials[] | {name,approved,expected,actual,verified}' "$d/expanded.json"
  jq '.control.evidence' "$d/expanded.json" > "$d/fail.json"
  bun "$release" rollback demo 2 "$safe" "007 became 7" "$d/fail.json"
  bun "$release" audit demo
  echo "Results in $d"
)
```

### What authorizes a label change

| Command | Required evidence | Effect |
| --- | --- | --- |
| `move` at revision 0 | None | Select the initial release |
| `move` at a later revision | Acceptance of the proposed release | Advance the label |
| `move` with a valid rejection | Rejection of the proposed release | Record the rejection and return an error. Keep the revision and selection |
| `rollback` | Rejection of the **current** release evaluated since its selection | Restore a previously selected release with no subsequent failure |

The [local policy](core/labels.ts) requires a reason and the current revision.
Evidence covers a completed process, must be at most 24 hours old and must
identify the evaluator and result. Each label accepts a given evaluator
and result reference once per release. After a rejection, a new passing
evaluation must be newer than every recorded failure of that release.
Malformed, stale or misdirected requests leave both logs unchanged.

`history` shows applied changes. `audit` also shows rejected candidates.
Each entry retains the actor, reason, policy digest and any evidence.
Existing processes keep their original pins. The CLI records the effective
user ID on POSIX. The database owner is trusted to supply genuine evaluations.
Keep the results files for the trial IDs and the full evidence behind each
reference. Scripted evaluations apply only to those exact releases.

## Where to make a change

| Concern | Public boundary |
| --- | --- |
| Immutable configuration, publication, process pins, label history | [core](core/index.ts) and its [types](core/types.ts) |
| Prompt recipes and content IDs | [Authoring functions](prompts/index.ts) and [local files](../../scripts/prompts.ts) |
| Conversation history and optional project data | [Context policies](core/context.ts) |
| Local graph, gate and lockfile fingerprints | [Bun source adapter](source/index.ts) |
| Transactional registry storage | [SQLite](sqlite/index.ts) or `memoryRegistry()` |
| Typed invocation, limits, gate results, redacted events | [SDK](sdk/index.ts) |
| Bind allowed host tools, history and model to structured requests | [Pi](pi/index.ts) |
| Observe native transitions, including eventless ones | [XState](xstate/index.ts) |
| Routing, persistence, recovery, release selection | [Factory](../../examples/orchestrator/factory.ts) |

The host calls `bindHarness` for each slot, then `bindGraph` once with its
installed graph, segmentation policy and bindings. Reuse the returned
session opener for every segment. Before recording a run it checks the
selected release against that installation, including slots the run may
never visit. Another function cannot take over a slot on the next turn.

The registry validates digest formats and stored content. The host supplies
the trusted code and computes its fingerprints from local sources. Build
the installation independently of the release being checked. A digest
alone cannot establish which code an arbitrary host ran.

An executor or gate receives an abort signal. A timeout ends the invocation
and discards late results. Synchronous code can only be checked when it
returns. The Pi adapter charges each reply before admitting tools. Delivery
waits for tools already using the checkout and collects partial edits before
releasing it.

## Read a trace backward

Start with `run.end` for the outcome and total usage. Within that run,
`harness.end` identifies the invocation and its result digest or failure
stage. Follow `invocation` to the corresponding `harness.start` for the
slot, harness ID and model. The process in `run.start` resolves to its
original composition through the registry, even after a label moves.

Each observed model, tool and gate call has a `call.start` and `call.end`
joined by `call`. The SDK records digests of the inputs and outputs the
adapter supplies. A tool can fail while its harness recovers and succeeds.
An SDK denial records a decision without charging a tool call. Invalid
arguments that Pi rejects before dispatch never reach the host tool.
Sum only `turn` events for tokens and `tool` events for admitted tools.

When delivery reopens after a crash, the SDK reconstructs
the last run's observed totals. An interrupted `run.end` has `partial: true`
and lists unfinished calls and invocations. A missing outcome cannot tell
you whether a write happened.

Trace events store identifiers, digests and counts. Separate application
tables record job content and reviews. Keep secrets out of release files
and tasks. The local loader checks the factory source closure, lockfile and
Bun version. Resume with the original checkout if they drift. Model IDs are
pinned but a provider can update the model behind an ID.
