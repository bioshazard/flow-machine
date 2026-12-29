# Build with Flow Machine

Flow Machine is a TypeScript SDK for building **executable state machines
with versioned agent harnesses**. XState runs the workflow. Pi runs the
agents. A harness defines one job’s instructions, model, tools, context,
limits and required result.

Suppose you change how a reviewer checks a patch. You can try the new
reviewer in isolation, adopt it in a delivery workflow and still resume
yesterday’s batch with the reviewer it started with. The SDK records which
version ran and validates the result before the workflow acts on it.

**Developer preview.** Run the SDK from this checkout. The APIs and release
format can change. [Wayfinder](../wayfinder/README.md) is the most complete
application here, an independent implementation of Matt Pocock’s software
development method.

## Try it offline

From the repository root, install the dependencies with [Bun](https://bun.sh/).
We’ve tested with Bun 1.3.14, Git 2.43 and Node.js 22.19. After installation,
these examples need no network, model credentials or T3 setup.

```sh
bun install --frozen-lockfile
bun test ./examples/hello-world ./examples/bug-triage
```

These two small machines use Pi and XState directly. The tests supply
scripted model replies so you can see exactly what causes a transition.

- [Hello World](../examples/hello-world/machine.ts) answers in prose. In JSON
  mode a second call formats the answer. Even valid JSON fails if the
  formatter changes a single character.
- [Bug triage](../examples/bug-triage/machine.ts) checks whether a report has
  steps to reproduce, expected behavior and actual behavior. The
  [tests](../examples/bug-triage/machine.test.ts) hold the prose fixed. Set
  `hasExpected` to `false` and the machine asks “What did you expect to
  happen?” instead of drafting an issue. The string `"false"` fails validation.

### Change a reviewer without changing a running batch

Now run a complete SDK example. It uses a temporary Git repository,
SQLite and scripted agents.

```sh
bun examples/orchestrator/reviewer-rollout.ts
```

The workflow pauses a batch, tests an updated reviewer against the same
patch and makes it the default. The new reviewer catches an ID formatting
error. Look at the last two rows to see which version each batch used.

| Batch | Reviewer | Decision |
| --- | --- | --- |
| `resumed` | A | `approve` |
| `fresh` | B | `changes_requested` |

The [rollout](../examples/orchestrator/reviewer-rollout.ts) exercises version
selection and recovery. The reviewers’ judgments are scripted. For a
separate check of what the patch actually writes, try the
[offline evaluation](../lib/runshape/README.md#compare-and-promote-offline).

## Build a workflow

Start with [standalone review](../examples/review/run.ts), a workflow with
one agent job. Follow the result from the model to the machine.

1. The [reviewer](../examples/reviewer/index.ts) binds an executor and
   validators to a named slot with `bindHarness`.
2. A [gate](../examples/reviewer/contract.ts) checks the reply against the
   original request. An approval without evidence for every acceptance
   criterion becomes `changes_requested`.
3. The [machine](../examples/review/machine.ts) routes on the validated
   verdict. Your application supplies the executable graph, grants tools
   and decides what to save at a checkpoint.

A release binds a specific harness to each slot in the graph. The SDK
checks the installed graph and contract fingerprints and records model
calls, tool use and outcomes. Resuming requires compatible code. A valid
verdict can still be wrong, and a model provider can change the behavior
behind a model ID.

The [SDK guide](../lib/runshape/README.md) shows how to reuse a harness,
[version a prompt](../lib/runshape/README.md#version-a-prompt) and
[read a trace](../lib/runshape/README.md#read-a-trace-backward). The source
lives under `lib/runshape/`.

## Try Wayfinder

Ask for a plan, settle product decisions and come back later to inspect
the spec and tickets. A ready ticket can go straight to build approval.
After approval, workers can edit independent tickets in parallel Git
worktrees. The workflow checks the combined commit and requests separate
reviews for product behavior and repository standards. Delivery ends at a
reviewed local branch.

The [offline rehearsal](../wayfinder/test/acp-v2.test.ts) uses scripted
agents and real Git operations. One test stops a build while two workers
are active, then resumes it through both reviews.

```sh
bun test --isolate --timeout 30000 ./wayfinder/test/acp-v2.test.ts
```

For live use, follow the [installation guide](t3.md)
to register the workflow in T3. Use a trusted project because build checks
execute local code. The workflow checks approval against the proposal
revision. A matching command alone can’t prove who authorized it. The
[analytics pilot](../wayfinder/analytics-pilot.md) documents that gap. The
[operator experience spec](../wayfinder/operator-experience.md) describes
what someone using the workflow should be able to rely on.

## Try a live model

[Sign in to Codex through Pi](t3.md#authentication) first. Set `PI_MODEL` to choose a Codex model available to your account.
These [Hello World](../examples/hello-world/README.md) and
[Bug triage](../examples/bug-triage/README.md) commands send requests to the provider.

```sh
bun examples/hello-world/cli.ts --json
bun examples/bug-triage/cli.ts "The export button is broken."
```

## Check a change

Run `bun run test:invariants` for the focused offline checks. The
[invariants](../INVARIANTS.md) link each commitment to regression tests and
known gaps. For the full suite, install the optional
[Pi discovery adapter](../lib/runshape/resources.md#preview-and-capture-workspace-instructions)
as well.

```sh
(cd scripts/pi && bun install --frozen-lockfile)
bun run ci
```

## Further reading

- [Project vision](../VISION.md) and [SDK v1 proposal](sdk-v1.md) cover
  the design and open questions.
- [PStack](../wayfinder/pstack-case-study.md) follows a planning effort
  through two failed drafts. A [second case study](../wayfinder/case-study.md)
  compares loading skills on demand with supplying them up front.
- Other examples cover [backlog planning](../examples/granularity-gradient/README.md),
  [subagents](../examples/subagents/README.md), [batch delivery](../examples/orchestrator/README.md)
  and [connecting Pi to an ACP client](../examples/pi-acp/README.md).

Flow Machine is [MIT licensed](../LICENSE). The [runtime skills](../wayfinder/vendor/LICENSE)
and [reference material](../wayfinder/docs/LICENSE) retain their upstream
MIT notices.
