# Wayfinder operator guide

[Set up Wayfinder in T3 Code](../../README.md#quick-start-in-t3-code)
or [start a conversation](#start-a-conversation) if it’s already installed.

- [Choose models](#choose-models) and [set a budget](#choose-a-budget)
- [Prepare clean worktrees](#prepare-clean-worktrees)
- [Review a proposal](#inspect-a-proposal) and [follow the work](#follow-the-work-in-t3)
- [Upgrade a session](#upgrade-a-session) or [recover a plan](#recover-a-plan-directly)
- [Explore the workflow](#what-runs-today) and [how it manages context](#the-graph-also-manages-context)

## Run the workflow

Wayfinder is our implementation of [Matt Pocock’s development method][method].
His [`/wayfinder` skill][wayfinder] maps decisions when planning takes
several sessions. The machine also handles changes that need no map.
Once you approve a build, it can carry the plan through implementation
and review.

### Rehearse offline

Use Bun, Git with `git merge-tree --write-tree` support and Node.js 22.13+
for the [benchmark tests](../test/benchmark.test.ts). From the repository root,
install dependencies and run the rehearsal.

```sh
bun install --frozen-lockfile
bun test ./wayfinder --timeout 30000
```

After installation the tests need no network, model login or T3 client.
They create disposable subscription projects and use real XState, SQLite,
Git and project checks.
The [ACP v1 test](../test/provider.test.ts) drives Pi Agent Core with a
scripted model stream, including file edits and an approval. The
[ACP v2 test](../test/acp-v2.test.ts) asks about progress with two workers
in flight, checks that both keep running, then stops and resumes the build.

### Keep everyday use separate from development

For live use, first run `bun install --frozen-lockfile` at the repository
root if you skipped the rehearsal. [Sign in to Codex through Pi](../../docs/t3.md#authentication)
on the machine running the provider or [configure another model](#choose-models).
Run one installer from the repository root. It prints the entrypoint to
register as a [local ACP provider in T3][t3]. Use Dev for an untagged checkout.

| T3 provider | Install command | Source |
| --- | --- | --- |
| Wayfinder | `bun run install:wayfinder:stable` | A clean checkout with a local Git tag at HEAD |
| Wayfinder · Dev | `bun run install:wayfinder:dev` | Your working tree, including local changes |

`bun run install:wayfinder` installs Dev. The stable entrypoint stays
at `current/scripts/wayfinder-provider.ts`. Dev uses
`dev/scripts/wayfinder-provider-dev.ts`. Keep the two provider IDs and use
the printed paths without resolving their symlinks.

Use the absolute path to Bun as the command. Pass the printed path,
`--check`, the absolute path to Bun and `test` as separate arguments.
Substitute a trusted check for your project. The check executes project
code on the host. No running Pi process is needed.

Open a new thread with the provider and [choose a budget](#choose-a-budget)
before sending the first message. Use `/access` to inspect the setup. Try
“I want customers to be able to cancel their subscriptions themselves.
For now, just give me a plan.”

An install moves only the selected channel for new sessions. Returning
sessions use the executable identified by the saved workflow graph and
dependency lock, with the original harness composition. Both channels
share immutable snapshots under `$XDG_DATA_HOME/flow-machine/wayfinder`
(default `~/.local/share/flow-machine/wayfinder`). Keep them for reconnects.

### Run a command from the conversation

Try “Start the demo locally and give me the link.” Wayfinder can use
Bash from the interview, grilling and ordinary discussion. An active UI
demo starts in its private checkout. Other commands start in the project.
Ask to stop the job by name when finished. The provider stops its managed
background jobs on session close. Use `/verify <origin>` separately to
check the UI variants.

**Full Access can run commands without another prompt.** This is general
host Bash, including writes. The starting directory is no sandbox.
Wayfinder sends each launch to the ACP client for permission. Choose
an approval mode in T3 if you want to review individual commands.
`/access` shows whether the session has Bash. Scouts, workers, personal
skills and live build status replies never inherit this tool.

The host needs `/bin/bash`. Commands start without shell profiles and
inherit only `HOME`, `PATH`, `LANG` and `TMPDIR`. Foreground commands have
a 60-second timeout. A background command can outlast its starting turn.

### Personal skills

To add a skill to T3’s `$` picker for new Wayfinder sessions, list it in
`~/.config/flow-machine/wayfinder/skills.json` (or use `$XDG_CONFIG_HOME`
in place of `~/.config`). The default list is empty. Each name must match
an installed `~/.agents/skills/<name>/SKILL.md` with a name and description.

```json
{
  "show-me": "visual",
  "frp-preview": "preview"
}
```

Start the message with the skill name. A mention mid-sentence is ordinary
conversation. The skill runs separately and leaves the pending question or
draft in place. Use `/status` to see where you left off.

- `text` gives a skill a short snapshot of the conversation and current
  work in a fresh Pi call. It has no tools. The call uses the selected
  model or the medium model for **Workflow models**.
- `visual` adds one private static HTML file per reply. Try
  `$show-me compare the two options`. The answer can be inline or link
  to a local file on the provider host.
- `preview` is specific to `frp-preview`. It runs the installed skill’s
  trusted `scripts/preview.py` with Python 3.11+ through host command
  permissions. After `/verify`, use `$frp-preview this` to propose the
  current prototype’s port. Check that the app still owns that port and
  is safe to share. The client must support confirmation to create or
  remove a route. Only login-protected sharing is offered.

```text
$frp-preview list
$frp-preview expose checkout 3000
$frp-preview status checkout
$frp-preview remove checkout 3000
```

The server must already be running. A route persists until removed.
Removing a route leaves the server running.

Each invocation saves the selected skill file and its identity under
the project’s private `personal/` state directory. Personal skills stay
outside the versioned workflow and its conversation history.

### Choose a budget

In a fresh T3 thread, select **Workflow models** and choose **Standard**
or **Generous** under **Effort** before sending the first message.
Even `/access` starts the effort and pins that choice. Use it to check
the limits. Start a new thread to change them.

For **Workflow models**, Effort controls the workflow budget. Each job
keeps its [own model and reasoning level](#choose-models). Picking an
individual model before the first prompt uses the provider's budget default.

Dev defaults to **Generous**. Stable and the standalone CLI default to
**Standard**. Set `FLOW_BUDGET_PROFILE=standard` or
`FLOW_BUDGET_PROFILE=generous` on the provider to change that default.
When embedding the machine, pass `tuning: { budget: "generous" }` to
`open`. The composition pins the limits. Reopening a thread under another
default preserves its original allowance. The build proposal also
shows what an implementation worker can spend.

| Limit | Standard | Generous |
| --- | --- | --- |
| Concurrent implementation workers per effort | 2 | 4 |
| Tokens per fresh implementation worker | 1,500,000 | 10,000,000 |
| Tokens per other invocation, including small builds | 600,000 | 10,000,000 |
| Calls per invocation with tools | 80, or 120 for research | 400 |
| Time per invocation | 15 minutes | 60 minutes |
| Time per command or background research job | 1 hour | 4 hours |

From 0.102.0 both profiles count fresh input, cache writes and output
toward the hard token limit. Cache reads still occupy the context window
and may cost money. If the provider gives only a total or its breakdown
doesn’t add up, the whole call counts. Earlier sessions keep their
original rules. See [what happened on PStack](../pstack-case-study.md#what-did-the-token-limit-measure).

Both profiles ask the spec writer to draft after 300,000 tokens or 72
tool calls and research to wrap up after 420,000 tokens or 108 tool
calls. These earlier cues still include cache reads. Changing the hard
limit leaves the point where the agent starts writing unchanged. Both
profiles use the same tools, approvals, check timeouts and review rules.

### Prepare clean worktrees

A fresh Git checkout lacks ignored files like `node_modules`. To install
locked dependencies before work starts in each checkout, run this once
in a trusted Bun project. Substitute your own absolute path.

```sh
git config --local flowmachine.prepare '["/absolute/path/to/bun","install","--frozen-lockfile","--ignore-scripts"]'
```

The setting is shared with linked Git worktrees, including those T3 creates.
The provider reads only the local setting, without includes. If absent it
skips preparation. Review the executable and arguments in `/access` and
the build proposal. Use `git config --local --unset flowmachine.prepare`
to remove it. An existing session requires its original commands on reconnect.

A build runs preparation independently before edits and before checking
each clean snapshot, including document commits and combined changes.
Commands inherit only `PATH`. Preparation may
create ignored files. If it fails or changes the checkout, the machine
stops before accepting any work from it. No installation runs during
planning, inspection or approval of a plan without a build.

### Keep intermediate checks fast

Pocock’s [implementation skill](skills/engineering/implement/SKILL.md)
calls for frequent focused tests during development and the full suite at
the end. Use the provider’s `--check` for the full suite. A project can set
a smaller command for the worker’s check tool, glossary and decision records,
ticket commits and combinations of parallel changes.

```sh
git config --local flowmachine.quickCheck '["/absolute/path/to/bun","run","typecheck"]'
```

Without that setting intermediate checks use `--check`. If the quick command
only checks types, the worker can call `check({ full: true })` to see a
behavioral test fail and then pass using the approved full command.
In both cases the machine
runs the full check in a clean checkout of the combined result before
review. A passing intermediate check cannot authorize delivery. A correction
that changes the result needs verification again. Preparation and intermediate
checks have ten minutes each. Final verification has thirty minutes.
For long failures the conversation shows selected diagnostics and the end of
the output. Some details may be omitted.

Both local settings are argument arrays. The provider runs them directly.
A project can explicitly choose a shell when it needs several commands.
Inspect the commands with `/access` before approval. Changes require a new
effort. To remove the quick check, run `git config --local --unset flowmachine.quickCheck`.

### Supply a ticket with an upstream release

If research identifies a dependency, the worker may still need its exact
bytes. On the host, verify the release and extract just the public files
you intend to share. Include the license. Check hidden files too. Every
file in this directory is available to the assigned worker.

From the Flow Machine repository, register it before starting a new
session or upgrading a blocked plan. For example, to let the
`import-icons` ticket use an icon set, run

```sh
bun scripts/grant-artifact.ts /path/to/checkout import-icons icons-2.1 /path/to/icons
```

The command records a digest and prints the path to the checkout's
`artifacts.json` under the host's XDG state directory. An optional last
argument supplies a previously recorded `sha256:…` digest to check.
The command refuses to overwrite an existing list. A tracked file of
the same name has no effect. Keep the source and list unchanged while
that session is in use. A changed grant requires a fresh composition
and approval. By default there are no grants.

Check `/access` and the proposal for the ticket, artifact ID and fingerprint.
Only the matching worker gets `read_artifact` for file listings and text,
and `copy_artifact` for a whole directory, including binary files. Each
source is limited to 4,096 entries and 32 MiB. Links are rejected.
The copy goes into a new directory in the isolated checkout and preserves
Git executable modes. It then behaves like project code. Check whether
your test command discovers upstream tests. In Bun, for example, use
`pathIgnorePatterns = ["vendor/icons/**"]` under `[test]` in `bunfig.toml`
to skip just those tests.

Keep the bundle in its own new directory. At review the host verifies
the committed paths, file modes and bytes against an approved grant.
Reviewers see a summary of an exact import alongside the full integration
diff. A changed, partial or pre-existing directory stays in the diff.
The 240 KB and binary guards still apply to the remaining change across
all tickets. A matching digest proves identity. It does not establish
that the upstream code is safe.

### Upgrade a session

Installing a release changes the default for new sessions. Existing
sessions stay pinned. To try the latest Dev release in T3, get the old
session ID with `/ids`, then start a fresh provider session in the same
checkout. Select Wayfinder · Dev and send `/upgrade <source session ID>`.

The command stages a copy for inspection. It never starts a build.
Use `/status` to see what came across. The original session and its
branch remain available.

- **Open interview** — Before the first map draft, answer the same open
  question. The public conversation, notes and research findings carry
  over. Private model history stays with the original session.
- **Saved map** — Continue from a decision boundary or from a completed
  map before drafting. See [map recovery](#resolve-linked-decisions) below.
- **Blocked build with a decision map** — Review the spec, agreed tests and ticket
  breakdown with `/proposal`. Use `/implement` to see the commands and
  approval choices. Before the first ticket lands, approval recreates
  agreed documents from the original base. If some tickets have landed
  and edits remain, the upgrade preserves the integrated commits and
  clarifications. Approval starts a new branch at the last integrated
  commit. Only unfinished tickets run. Checks and review cover the
  combined change.
- **Direct assignment** — Review a blocked plan or continue verification
  of a single change that already landed.

The source must be idle. A plan needs the original starting commit.
A changed tracker, missing research note or unexpected delivery branch
blocks an upgrade from a decision map. Each integrated ticket must match its
dependencies and Git history, including any parallel worker commit.
Pending drafts, prototypes, unresolved build questions, unintegrated
edits and mapped builds already in verification stay on their original
release.

### Recover a plan directly

For an interrupted small change or standalone ticket, open a fresh session
in the same checkout and use `/fork-plan <source session ID>`. Find the ID
with `/ids`. The original effort stays on its release.

- If the first check blocked before work landed, review the agreement,
  tests and new commands before approving a local build.
- If the change landed and verification stopped, choose **Continue
  verification** or **Keep paused**. Continuing puts the saved commit on
  the new effort’s branch and reruns the full check. Review and any
  necessary fixes follow. The implementation stays intact.

The source must be idle and the starting commit must match. A pending
merge, product question or prior review needs the original effort.

### Serve a specific version

For a comparison, register a separate local ACP provider per release.
Give each one a distinct name and point it straight at the CLI in a
fixed checkout with dependencies installed.

```sh
bun /absolute/path/to/flow-machine/wayfinder/cli.ts --check bun test
```

For an already installed snapshot, `realpath` resolves the current CLI
to a fixed path you can register before upgrading.

```sh
realpath "${XDG_DATA_HOME:-$HOME/.local/share}/flow-machine/wayfinder/current/wayfinder/cli.ts"
```

Both entrypoints accept the same access flags and check command.
T3 associates existing conversations with the original provider ID.
Changing the command in place preserves that identity. Registering a
second provider does not move conversations to it.

### Start in an empty folder

Open the folder and describe what you want. The interview and decision map
can run before `git init`. A local scout can already read eligible text
files in that folder. Formal research uses committed files and any
external readers the host has granted.

The first proposal, spec or prototype needs a starting commit. In an empty
folder the machine asks before initializing Git and creating one empty
commit. Choose **Not now** to leave the folder untouched and use `/resume`
when ready. If your client has no forms, use the exact `/init` command
shown by `/status`. You still review and approve a build separately.

If the folder already contains files, choose what to include in your first
commit yourself, then use `/resume` in the same conversation.

**Known limit for a first build.** If the plan includes a glossary or
architecture decision, the machine checks that document commit before the
first implementation worker starts. In a completely empty repository
`bun test` fails because there are no tests yet. For a delivery trial use
a project whose configured check already passes. You can still plan
and save in an empty folder. See the [pilot and proposed regression test](../analytics-pilot.md#what-to-test-next).

### Choose models

Select **Workflow models** in T3 for the following Codex defaults. Picking
an individual model replaces the model for every job. `PI_MODEL` sets the
initial selection. The reasoning pinned to a job still applies.

| Job | Model | Reasoning |
| --- | --- | --- |
| Discuss a running build, pause, pending draft or delivery report | GPT-6 Luna | Medium |
| Intake, grilling, prototype feedback and logic/UI prototypes | GPT-6.3 Astra | Medium |
| Map the decisions and research evidence | GPT-6.3 Astra | High |
| Write the spec and plan ticket dependencies | GPT-6.3 Astra | High |
| Look up a project fact, implement an approved ticket or make a correction | GPT-6.2 Sol | Medium |
| Review the spec and repository standards independently | GPT-6.3 Astra | High |

**This is our Codex interpretation.** Pocock recommends [the strongest
model for grilling](https://www.aihero.dev/skills-grill-me), where the
agent has to spot problems the user missed. A cheaper model can implement
a well-specified change. His [effort guide](https://www.aihero.dev/ai-coding-dictionary/effort)
pairs medium with everyday work and high with consequential decisions
and multi-step plans. In his [NetworkChuck interview](https://www.youtube.com/watch?v=mU8WKII1gpk&t=1917s)
he describes using Opus at medium most of the time, raising effort for
web research, difficult debugging and [verification](https://www.youtube.com/watch?v=mU8WKII1gpk&t=2830s).
Our two reviewers read a diff and evidence from project checks. They do
not operate a live application.

[Recipes](../recipes.ts) request large for judgment and medium for bounded
implementation. The [host](../compose.ts) supplies the models. A new effort
stores the mapping in SQLite and restores it when you switch back to
**Workflow models**. Each invocation records its model and effort.

* `FLOW_MODEL_PROFILE=codex` selects the defaults above. Small is available
  as Luna 6 for custom recipes. No default job requests small.
* `FLOW_MODEL_PROFILE=zai` with `ZAI_API_KEY` binds large, medium and small
  to GLM 5.4, 5.3 and 5.3 Flash at high. Codex uses strict JSON schema
  output. The Z.AI adapter requests a JSON object and supplies the schema
  in the prompt. Both validate the response locally.
* Override one size with `FLOW_MODEL_LARGE`, `FLOW_MODEL_MEDIUM` or
  `FLOW_MODEL_SMALL`. Use short Codex IDs or `zai/model-id`. Set its
  corresponding `FLOW_REASONING_LARGE`, `FLOW_REASONING_MEDIUM` or
  `FLOW_REASONING_SMALL` to change the default effort. For example,
  `FLOW_MODEL_MEDIUM=gpt-6-luna` changes both the project scout and the
  implementation worker.

The [release](../release.ts) pins high effort for mapping, research, the spec,
ticket planning and both reviews. Other jobs inherit the selected model
profile’s level. A pinned harness setting wins over the profile default.

When embedding, pass `modelSizes` to [open](../compose.ts). Start from
`wayfinderModels()` or supply your own [SDK mapping](../../lib/runshape/README.md#version-model-settings-with-the-harness).
Use `tuning.sizes` and `tuning.reasoning` for a job-specific change to the
release. For a provider outside the bundled catalog, supply an executor.

The [recorded experiments](../routing.md) keep their original assignments
so you can repeat them after the application defaults change.

### Choose a context policy

New efforts keep one Pi conversation through the interview, spec and ticket
breakdown. A small change goes straight from the interview to an approved
build in that conversation. In either case, the next harness can see what
the scout reported and why the person corrected the original request.
It gets its own tools and instructions. The scout’s private search stays
with the scout.

The [release](../release.ts) pins this choice for the interview, spec, ticket
breakdown, small build, map survey and each decision interview.
Set `tuning: { planning: "projected" }` when calling `open` to start each
job with the selected dialogue and artifacts instead. The default is
`"continuous"`. Reopening an effort keeps its original choice.

On Codex, these harnesses use a stable Pi session ID.
The same effort keeps that ID after a restart.
The provider decides how much input it can reuse. This works with the
standard `reference` profile and requires no extra file access.

The release pins `planningCache: "process"` independently of conversation
history. To let the provider choose routing without an explicit key on
those steps, pass `tuning: { planningCache: "default" }` to `open`.
Fresh implementation workers have their own `implementCache` setting.
It defaults to `"process"` so successive tool calls can reuse a prefix
without importing another worker’s conversation. Set it to `"default"`
for an unkeyed comparison.
Other steps keep their profile settings.
[See the controlled replay](../tuning.md#does-planning-need-an-open-connection-to-reuse-input).

Set `WAYFINDER_PROFILE` before opening a new effort to change how skills and
project files reach each job.
The default `reference` reads project files on demand. To try role-specific
skills, set `WAYFINDER_PROFILE=keyed` to preload them or `WAYFINDER_PROFILE=lazy`
to offer supporting skills through `load_skill`. Both use the same model
settings and Pi connection policy. In every profile, both implementation
roles can load [codebase-design](../vendor/skills/engineering/codebase-design/SKILL.md)
when a design question comes up. Every profile except `reference` can send
small tracked source files to the project scout, spec writer and implementation
worker automatically, including uncommitted edits during planning. Credential
filtering is heuristic. Use these profiles only on trusted projects.
[Read the case study](../case-study.md) or [compare the measured profiles](../tuning.md),
including cached and fresh input.

## Start a conversation

Describe a change or paste a ticket. The interviewer uses [Ask Matt][method]
to decide where to start. It can ask independent questions together and
recommend an answer to each. Questions that depend on your reply wait for
the next round. If a ticket lives in an authorized project, give the
interviewer its URL. The scout can read that issue for you.

| What you bring | What happens next |
| --- | --- |
| An actionable ticket | Review that single assignment for a local build. |
| A small change | Settle any open question, then approve the agreed change directly. |
| A question you need to try | Experiment with a disposable demo, then return to the interview. |
| A larger build or an explicit request for a breakdown | Agree on what to test, then review the spec and tickets. |
| Decisions that need several planning sessions | Work through a Wayfinder map in this conversation. After saving the decisions, agree on what to test and review the spec and tickets. |

### Try one decision

You can ask for a prototype midway through an interview without changing
the map. For example, ask “What happens if I undo cancellation after renewal?
Let me try it.” A [logic prototype](../adapters/prototypes.ts) is a single
offline HTML file. Ask “What does undo do here?” and the demo stays open.
Ask for another scenario to try a replacement. When you know what you want,
tell the interviewer what to keep and why. Use `/back` to leave the demo
without a verdict.

A UI question gets several variations on one page in a private Git worktree.
The worker writes the source there. Wayfinder checks the changes and saves
a prototype commit. If generation fails, `/resume` retries the saved brief
in a fresh checkout.
Inspect the changes and the suggested command before starting the app there.
Send `/verify http://localhost:3000` with the actual port. Chrome or Chromium
must be available locally. The browser allows only GET requests to that local
origin. It checks each variant URL, the switcher and the arrow keys. You
judge the design and behavior. A replacement on the same mapped question
starts a fresh demo conversation and needs its own check. The prototype stays on
a local `wayfinder-prototype/<id>` branch. Delivery starts from the project commit.

If the UI won't launch, ask for help or say “Let's discuss it without a
demo.” On a saved map, `/back` returns to the same question. The question
stays in scope and no prototype verdict is recorded.

### Resolve linked decisions

Before the first map, the interviewer proposes a goal and scope. Confirm
it or say what to change. The planner uses your reply to explore which
decisions are open and how they depend on each other.

**You can save progress on an open question.** Say “Keep this as my
meeting agenda and pause.” The agenda stays in that interview. `/map`
shows it, and `/resume` brings it back without starting work. When you
have the answer, reply in the same session. Saving the reviewed answer
closes the question and can unlock the next step.

**Review a draft in the thread.** Wayfinder shows a short summary and
what saving will do. **Review full draft** opens a private Markdown copy
outside the project. Use `/map full` to read it inline. The run has already
ended. Come back whenever you like and use `/map` to see the summary again.

Reply `save` to accept the displayed draft or use the exact
`/review save <name>` command shown with it. Ask a question, describe
an edit, or use `/review discard <name>` to drop the draft. Editing the
Markdown file has no effect. A revised draft gets a new name and needs
its own approval. Saving a decision never authorizes a build.

With no pending draft, `/map` shows the current map and `/next` opens a ready
question. Use `/next <title>` to select one. Before saving a map you can discard its
draft and use `/back` to continue the interview. After saving, `/skip <reason>`
proposes moving the current question out of scope. Discard the draft if
you want to keep discussing it. Once saved, the ticket stays closed for
this effort, even if an earlier answer changes. Start a new effort to
bring it back into scope.

Researchers check committed files and approved pages. While a worker checks
the billing terms, you can decide whether to email a receipt or try an
undo button. The question about when access ends waits
for the terms. A cited finding goes on the decision ticket, even between
messages. Use `/map` to see the finding or learn which source is missing.

When research pauses, use `/research <ticket ID>` to inspect the cited
work so far. The ticket stays open. Use `/resume` to give a fresh worker
the saved handoff, or describe how to narrow or split the question. A
hard stop preserves the last saved handoff. If there is none, the machine
warns that a retry would start over.

The planner groups research by the decision it informs. A research worker
can request up to 12,000 characters per external read. After 108 calls or
420,000 tokens including cached input, the host withdraws tools and
requests a final structured reply. The [budget profile](#choose-a-budget)
sets the hard limits.

The spec writer starts with the agreed answers and can open individual
research notes for missing details. At 300,000 tokens including cached
input or 72 tool calls, the host ends collection and requests a draft with any gaps
identified. The hard limit still applies to that final call.

A fresh implementation worker gets the ticket, full parent spec,
agreed terms, assumptions, exclusions and a decision index. It can
open individual citations and notes with `read_decision`. A hard stop
discards unfinished edits. Retrying starts
that assignment in a clean worktree and preserves checked sibling work.

To carry an idle saved map to a new release, use `/ids` in the original
effort. In a fresh session in the same checkout, use `/fork-map <session ID>`.
The machine copies the interview, saved decisions, notes and source findings.
It keeps the original process pinned. Private agent transcripts, work in
progress, prototypes and build permissions stay behind. For an open map,
`/resume` reviews the research scope before work restarts. If all questions
were settled and drafting stopped before test review, `/resume` goes
straight to drafting from the same agreement.

For example, the **Paid access** ticket might say “Access ends at expiry.”
Use `/research` to list the saved notes, including work in progress. The
local store links each available Markdown file. Use `/research terms` to
read that ticket’s note and sources in chat. Opening a note runs no agent.
An interviewer can open the same note by ticket ID when the distinction matters.

When the missing evidence is the next thing to settle, you can name a
source, use `/resume` to check again, or explicitly accept an **unverified
assumption**. A reviewed change to the research
question or its prerequisites also lets the worker try again.

### Follow the work in T3

The main conversation shows the current operation, including work the
machine does itself. After you agree to the tests, **Save the agreed
spec** finishes before **Break the spec into tickets** starts. Test and
build approvals still have their own forms in clients that support them.

Open **Research the decision map** in T3 to see how many lookups have
finished. The count updates in place. Each lookup labels its tools and
outcome with the question it investigated. A finished lookup can leave
a question open. Use `/research` to read the notes and `/status` to see
the current question without starting work.

Expand a tool call in the main thread or inside a worker to see what
it checked. For example, `Read subscription.js` shows how much text
was returned. A file listing shows a count and up to three eligible
names. When the agent discovers a host tool and uses it, you can see
which method it called, such as `t3_thread_read`. The search terms,
message contents and file bodies stay private.

During implementation you can also inspect an artifact or a recognized
Bun test command. A custom command shows its scope. Where available, the
result includes the tool's acknowledgement, Bun totals or a short
diagnostic. A failed test followed by a passing one can be part of TDD.

Each candidate gets a clean worktree check. The parent shows which
changes are being combined and when the joint check runs. ACP v1
clients show a single timeline with worker names beside their calls.
Cancelled calls finish in place. A retry gets a new entry.

The [shared projection](../../lib/flow-activity.ts) reads SDK events as
they occur. The [application](../application/step.ts) reports operations
such as Git setup and integration through a separate observer. The
[tool adapter](../adapters/pi/activity.ts) selects display fields once per
call. The [ACP transport](../../lib/acp/index.ts) puts each event in its
session. Activity adds no messages to the model's conversation.

In ACP v2 the context meter shows the last measured model call in that
session, including cached input and the reply. A fresh projection can
lower the reading. Each worker reports its own window. While a scout
works, the parent keeps the interviewer’s last reading. New tool results
count once the model processes them. A missing measurement leaves the
previous reading alone.

### Let the interviewer look things up

Use `/access` to inspect the model selection, preparation, check and
available sources. A fresh scout can investigate a question during an
ordinary interview. A full decision map is optional. Use `/sources` to
revisit saved external interview findings. A mapped research ticket has
its own cited note under `/research <decision ID>`.

A scout can establish that a pilot is planned even if it cannot open
the linked issue assigning an owner. In that case T3 reports a partial
finding. After reconnecting, `/sources` shows the plan and the reference
the scout read, followed by “Who owns the pilot?” under **Still unresolved**.

When the interviewer asks about the checkout, project issues and the public web
in one batch, all three scouts can start together. Requests to the same
source take turns. If a question depends on a finding, the interviewer
can ask it on the next turn. The interview and `/sources` keep findings
in request order, even when the last scout finishes first.

ACP v2 reports each scout as a child session. ACP v1 shows a search tool.
Both show where the scout is looking and whether it found evidence.
In T3, **Check project issues** and **Read from the public web** identify the
operation without exposing a private query or URL in the activity feed.
The interviewer receives a finding and references. The scout can search for
a term anywhere in a long document and page through 2,000 characters at
a time. Multiple passages share one copy during that lookup.

In a new T3 conversation, try **“What’s issue #4 about?”** T3 chooses
the tracker for the current project. For a Forgejo repository, that can
go straight to Forgejo. You don’t need a project ID or a `--t3-session` flag.
Check `/access` for `t3-issues` and `t3-prs`. These readers can search,
list and read issues and pull requests, including recent issue comments
and PR check counts. The workflow still keeps its own tickets locally.

You can also ask **“Open an issue for that follow-up.”** During an
interview, a decision conversation or a discussion of the work, the agent
can discover and call any tool that T3 advertises for that session. It
looks up the schema when needed. You can ask which operations are available
before choosing one. For example, some trackers allow closing an issue but
offer no way to delete it through T3.

T3 receives the tool name and arguments for a permission decision. Your
runtime mode can allow the call automatically, prompt or deny it. A tool
can have external effects, including pushing a branch when opening a PR.
If a call is interrupted, check the tracker before repeating the request.
The external change may have succeeded even if the answer never arrived.

Outside T3 the CLI starts with project files only. Add any of these options **before**
`--check` when registering the provider.

| Option | Access |
| --- | --- |
| `--source https://example.org/guide` | Read one exact HTTPS page. Repeat for up to eight pages. |
| `--web` | Discover public GitHub repositories and read public HTTPS pages. Set `BRAVE_SEARCH_API_KEY` in the host for general web search through Brave instead of GitHub discovery. |
| `--gitlab team/project` | Use the host's stored `glab` login to search open issues and read individual issues in this GitLab.com project. Repeat for other projects. |
| `--gitlab-session` | Discover GitLab.com projects by name using the host's membership. Read a project's README.md, open issue list or an issue by URL with the host's login. |

Both GitLab options use ACP permission requests. The adapter proposes
the exact `glab api` GET before running it. T3 can allow it, prompt or
deny it according to the current runtime policy. If the client cannot
answer, the command does not run. The agent has no shell or token.
Use the project-specific option when access should cover just one
project. With `--gitlab-session`, direct links can address any project
the login can read, subject to the same check.

Build approval is separate from Full Access. Interview, grilling and
discussion agents get the live catalog, with one exception. During a
running build, discussion gets only a progress summary and the recent
exchange. Scouts and researchers keep their scoped readers. Implementation
and review workers receive no T3 tools. The provider ignores other
client-supplied MCP servers.

For example, to investigate a provider's support for importing existing
resources, register a provider with public lookup enabled.

```sh
bun /absolute/path/to/flow-machine/wayfinder/cli.ts --web --check bun test
```

A web search sends terms to the search service. External readers can
send requests to third parties. Each public web request has ten seconds
for DNS and download together. A timeout leaves the scout free to try
another source within its grant or report what it couldn't verify.
Each external scout sees only its assigned
reader. A mapped researcher can combine all configured sources, and an
interviewer can pass details to another scout. Instructions tell them to
keep private details out of public queries. If confidentiality requires
isolation, register separate providers for private projects and the web.
The selected model receives retrieved content. File and credential filters
are best effort. A new grant requires a new effort. Pasting a URL into
chat cannot expand the current permissions.

Hosts can pass [readers](../../lib/context/index.ts) through `open({ context,
... })`. Each reader supplies a distinct ID, a public description, a read
method and optionally search. Include any scope in the ID or description.
The composition pins this catalog. Keep credentials in the implementation.
The [MCP resource adapter](../../lib/context/mcp.ts) takes an explicit list
of resources and a connected client's read method. The separate
[T3 adapter](../../lib/t3-session.ts) matches the session’s `t3-code` offer
against the host’s helper and endpoint. The [MCP client](../../lib/t3-tools.ts)
uses that session’s authorization for discovery and invocation. The release
pins the [two host tools](../adapters/pi/host-tools.ts) and the roles allowed
to use them. T3 controls the catalog behind them at call time. Tool results
are text or JSON capped at 32,000 characters. Binary blocks appear as
placeholders. The [project readers](../../lib/context/t3.ts) use a separate
grant restricted to four lookups.

### Decide what to test

A test through the billing API can show that renewal stops. It misses
whether customers can find the cancel button. If that matters, ask to
include the settings page. Each proposed check says where it runs, what
it covers and what it misses.

For a larger change, **Agree and draft tickets** saves the spec to the
local tracker and starts the breakdown. Read it with `/spec`, even if
ticket drafting gets interrupted. Clients without forms can send the exact
`/tests <name>` shown in the reply. The numbered tickets show what each
delivers and which others must finish first. Ask for a split, a merge
or a change to a dependency. A small change or ready ticket includes
the proposed tests in its single approval.

**Saving a map or agreeing to tests never authorizes a build.**
Pocock’s [guide to starting implementation](https://github.com/mattpocock/skills/blob/688f28b1fffc493a91d0d92f4a41ec1a8a853194/docs/engineering/implement.md#when-to-reach-for-it)
leaves the start to the person. In T3, choose the build option on the
proposal. Say “go ahead” to see the choice again. The shortcuts
`/implement` and `/build` also reopen the form. Opening or dismissing it starts no work.
The adapter attaches the displayed revision when you choose to proceed.

The revision name is a Flow Machine safeguard. Clients without forms can send
the exact command shown in the reply. For example, `/plan creeping-jellyfish`
saves that revision. Later, `/build creeping-jellyfish` authorizes a local
build of the same revision.

Names stay with their targets across conversations in the project. If you
change the plan, use the new name. The old one cannot approve the change.
Use `/ids` to see the full identifiers and Git commits.

### Inspect a proposal

The approval form shows a short overview of the spec, the agreed test
areas, what each numbered ticket delivers and its dependencies. Clients
without forms show this in chat. Choose **Keep discussing** to check
a detail first. If the plan is already saved, choose **Keep the saved plan**.

- `/proposal` shows the current ticket order and dependencies.
- `/proposal spec` shows the spec and what the agreed tests cover and miss.
- `/proposal 2` shows the second ticket, including its acceptance criteria.
- `/proposal full` shows the complete spec and ticket breakdown.
- `/status` shows the approval choices. Once you save the plan, it
  summarizes the tickets and their dependencies.

These views read the current proposal directly. Ticket numbers refer to
that revision and can change after a split or merge. Use `/tickets` for
the saved tracker. Approval always covers the entire revision. After
you save a plan, tell T3 when you’re ready to build.

### Pick up one ticket in another conversation

Suppose you saved a plan for cancellation and undo. You want to try
cancellation separately before committing to the whole build.

1. In the original effort, use `/tickets`. Copy the `/ticket <reference>`
   command beside **Schedule cancellation**. Undo depends on cancellation,
   so it stays with the full plan.
2. Start a new Wayfinder conversation in the same project and paste the
   command. Review the ticket and its parent spec. Only that ticket is
   in scope. Settled answers, assumptions, exclusions and agreed terminology
   travel as reference material. The original conversation and approvals stay
   private. The new effort has no permission to write the source notes.
3. Approve a local build there if you want one. It has its own branch
   and tracker. Completing this copy leaves the original plan unchanged.

The command is available for independent tickets in saved plans before
the build starts. Build plans with prototypes in the original effort,
which owns the private demo files. Replacing the plan or starting its build retires the
old references. If the project moved, review the plan on the new base.
Editing the imported scope creates a local proposal.

### Change a plan or pick it up later

**“Why does undo depend on cancellation?”** Ask about a proposal or a
saved plan. The interviewer can return `explain` with an answer. The
machine keeps the revision and shows no new approval prompt. Only the
latest exchange goes back to the interviewer for follow-ups. It stays
out of the scope, ticket breakdown and build instructions.

**“Keep the policy but leave out the ADR.”** You can withdraw an interview
note by name before a build. If the note came from a mapped answer, revisit
that decision. Use `/docs` to check what will be written.

**“Split the undo ticket in two.”** If the starting commit is unchanged,
the machine can keep the spec and ask the slicer to revise the breakdown.
You see which tickets changed, which were added and which disappeared.

**“Actually, cancellation should end access immediately.”** If you agreed
on the policy in conversation, the interviewer can ask whether undo should
restore access and then revise the spec. If you saved a decision map, the
machine follows its dependencies and shows which answers would reopen.
You review those changes before saving. Unrelated answers and citations
stay in place.

**“Finance and Support need to work this out over several meetings.”**
An agreement made in conversation can become a first map. The planner
receives the agreement and new request in a separate, tool-free call.
It proposes questions for the affected choices and puts unchanged terms
in the notes for review. The machine keeps the [structured result](../domain/planning.ts)
out of the interview transcript. Only IDs of settled decisions on a saved
map can be reopened.

While the interviewer determines whether you want a change, the machine
suspends approval. If interrupted, use `/resume` to finish that turn.
An explanation restores the same plan. An edit retires its revision.
After a build starts, use a new effort for changed scope.

- `/map` shows decisions and points to the research behind them.
- `/research` lists saved research notes. Add a ticket ID to read one.
- `/tickets` lists saved decisions and delivery tickets. Copy a command
  from the list, such as `/tickets delivery A`, to read the full ticket.
- `/docs` shows the glossary terms and architecture decisions in this effort.
  Reading either tickets or documents makes no model call.
- `/status` summarizes the saved plan with the same revision, starting commit,
  target branch and commands you saw at approval. During a build it
  shows which tickets have landed, passed checks or are waiting on other
  work. Reading status runs no jobs.
- `/checks` shows the latest failure excerpt or the successful output for
  the reviewed commit. It never reruns a check.
- `/reviews` shows the saved reports by commit.
- In ACP v2, `/pause` lets current work finish and saves checked candidates.
  `/stop` interrupts the build immediately. Uncommitted edits in worker
  checkouts can be lost.
- `/resume` picks up an interrupted edit, spec, ticket breakdown or build.
  A pending test proposal still waits for your answer. If you already
  agreed and ticket drafting failed, only ticket drafting runs again.

Ask “Build the plan I reviewed” to see the saved revision and build choice
again. A plain request can bring up the choice. Only the explicit action
allows work to start.

The machine checks the approved revision before dispatching work. Implementers
and the spec reviewer get that decision with their assignment. This matters
when you ask for a draft first and approve it later. A reviewer reading only
the original request could mistake the wait for approval for a permanent ban
on implementation. The standards reviewer needs only the change and the rules.

**Build permission includes executing project code on this host.** Each
worker can edit a detached worktree and invoke the configured check.
Two checks can run concurrently, so avoid shared ports or a shared test database.
Git worktrees isolate file changes. They do not sandbox processes. Choose
a trusted check that works in a fresh checkout with only PATH inherited,
without dependencies from the original checkout. Keep secrets out of the
arguments, test output and project files sent to the model.

## Why Pocock’s method fits

[Ask Matt][method] describes how to choose a path through the skills.
That choice is as important as the skills themselves.

- If the change fits in a conversation, settle it there and build it when
  authorized.
- If the build needs several sessions, preserve the agreement in a spec
  and break it into implementation tickets.
- If even the **planning** needs several sessions, use [`/wayfinder`][wayfinder]
  first. Its tickets are questions. Closing the map means the decisions
  are settled. The spec and implementation tickets come next.
- If someone brings an existing bug or a ready ticket, enter where the work
  actually is. A clear assignment shouldn’t require another planning interview.

[Implement Spec][implement-spec] describes how to deliver a whole spec.
Fresh workers can take independent tickets in separate worktrees. They
share a spec and an integration branch. As changes land, more work becomes
eligible. The combined result gets reviewed.

The [operator experience spec](../operator-experience.md) describes how
this division of work should feel. The model judges whether a prototype
would help. The person judges the prototype. The machine is responsible
for preserving that decision and its evidence through later revisions.

## The graph also manages context

**A workflow transition and a context transition should be independent
decisions.**

Consider the promise to keep access through the end of the paid month.
The conversation may contain the best explanation of why that matters.
Keeping it available while drafting the spec and dividing the work helps
preserve that intent. A worker implementing cancellation needs the agreed
rule, relevant code and acceptance criteria. It can skip the discussion
about future plan changes.

Pi saves the private transcript in the effort database alongside the
accepted workflow checkpoint. It can contain project text and tool reports.
An interrupted draft or rejected response stays out of the next attempt.
An explanation leaves the proposal and its history intact. If you ask
“Could we combine those tickets?” and then say “Do that,” the ticket
writer keeps the original scout findings and receives the agreed change.
The alternatives you discussed stay out of its instructions.

The [map survey](../test/map-continuity.test.ts) and each decision keep their
own conversations. A scout’s report stays with the question that prompted
it, even after a restart. Use `/back` before saving a map to return to
the original interview with your corrections.

A [prototype](../test/prototype-continuity.test.ts)
pauses the interview. The worker gets a brief and the interviewer can
still use earlier scout findings to discuss the result. If you choose a
variant, your reply and the accepted evidence travel forward. If you use
`/back`, the interview resumes without the experiment. In both cases the
demo discussion stays behind. Trying another demo leaves earlier decisions
in place. When you change your mind, the interviewer identifies which
decisions you replaced. The machine removes those examples from the
proposal and withdraws the next worker’s access to them.

Replaying a conversation consumes context even when the provider caches
some input. There is no automatic compaction at a token threshold.

Pocock’s [phase boundary guide][boundaries] gives the author five choices.

| Choice | When it earns its place |
| --- | --- |
| Continue | The original conversation is still the best source for the next step. |
| Clear | The next job has enough durable input to start fresh. |
| Hand off | A different person, workspace or harness needs a portable account of unfinished work. |
| Delegate | A bounded task can run independently and return evidence. |
| Compact | The person is still working through the same problem and a focused summary will do. |

One T3 thread can preserve the person’s experience across many model
sessions. The author decides what each job can see, what it can retrieve
on demand and what survives it. The graph can carry references to decisions,
commits and findings instead of copying every worker’s transcript.

The goal is to keep useful evidence close and spend fewer tokens replaying
irrelevant history. To establish whether that works, count the whole effort,
including child runs, summaries and repeated instructions. Check the quality
of the delivered change too.

## What the author publishes

**Pocock could become an author on this platform without becoming a
platform engineer.** He could keep writing skills in Markdown and refining
his approach. The [SDK](../../lib/runshape/README.md) should let him compose
existing workflow pieces, specify the decisions that belong to people and
release the result as a runnable product.

Imagine a release called *Wayfinder 1.4.0*. It identifies the workflow
graph, the harness bound to each job, the exact prompts and skills, the
model choices allowed, the context rules, the tools and delegation grants,
and the checks that determine when a result is acceptable. The distribution
also supplies the compatible executable code that enforces those rules.

Suppose the author improves the interview in 1.5.0. A new project can adopt
it. A project halfway through a spec can finish with 1.4.0. That promise
requires retaining the matching executable as well as the saved
composition. The practitioner’s credentials, project data and local
permissions stay with the practitioner.

Later, a trace can answer a concrete question. Which interview produced
the decision that the reviewer found ambiguous? The author can revise that
harness, compare the two releases on the same work and decide whether to
promote the change. A hosted service could help with that. Local execution
should stand on its own.

## How it reaches T3

**The SDK is reusable, the methodology is independently distributable,
and ACP is a presentation adapter.**

The author publishes a named provider that speaks the Agent Client
Protocol (ACP). A practitioner adds it to T3, chooses a model and starts a
thread. [T3 supports local commands and the ACP Registry][t3]. A local
command is enough to prove the experience. Registry distribution would
make it discoverable alongside other agents.

During planning, the [ACP adapter](../adapters/acp/research.ts) presents
each batch of lookups as one background session in ACP v2. Researchers
run as children of that session. The main thread shows explicit map
approvals. Automatic saves stay off the timeline.
Cancelling the foreground turn leaves searches running.
Closing the session stops unfinished searches. Reopen
the effort and use `/resume` to restart them. Reading `/map` starts no work.

In T3 over ACP v2, each implementation worker gets its own card beside
**Build approved changes**. Open a worker to follow its edits, checks
and requested reviews. Open the build to see integration, the combined
check and final reviews. The outcome or next question comes back to the
main conversation.

Workers can start after the main turn finishes. We verified this on T3
Nightly `0.1.19-nightly.20261231.7071` by starting two workers while the
thread was idle, then starting a third as the first finished. Each card
showed its own live tool activity without another prompt.

On T3 versions before the [background card fix](https://github.com/pingdotgg/t3code/pull/68828),
set `WAYFINDER_NESTED_WORKERS=1` in the provider environment. Workers
then share the build timeline, with ticket IDs beside their tool calls.
Other ACP v2 clients keep workers under the build by default.

While the build runs, use `/status` for progress without a model call.
For a question like “Why is undo cancellation waiting?”, the `discuss`
role gets a fresh summary of workers, checks and ticket dependencies.
It can refer to the last exchange during this build. It has no tools,
worker transcripts or authority to change the plan. If the build finishes
or needs a decision mid-reply, its outcome takes priority.

You can still inspect `/tickets`, `/checks` and `/reviews`.
Say “pause the build” to let current work finish, or
“stop the build” to interrupt it. Use `/resume` to continue. A retried
worker gets a new child ID. Reusing a checked candidate starts no worker.

[Cancelling a foreground reply](https://agentclientprotocol.com/protocol/v2/prompt-lifecycle)
leaves listed background work running. A client can also
[close the session](https://agentclientprotocol.com/protocol/v2/session-setup),
which stops all its children. Reopening shows the saved checkpoint.
ACP v1 keeps the build attached to the prompt and shows worker tool calls.

The same machine could drive a terminal conversation. A different author
could use the same SDK to publish a different engineering method. Neither
needs to own the user interface.

## What runs today

The [machine](../application/machine.ts) has one [release](../release.ts) and
one checkpoint per effort. Each job has its own versioned model settings,
pinned skills, permitted tools, input and output. The [skill bindings](../vendor/README.md)
explain what the host adds to each job and why. An interview can ask a
question, offer a single assignment, request a demo, map decisions or
draft a spec. A ready ticket or small change goes straight to approval.

**The interviewer keeps the finding.** Intake, mapping and grilling can
ask a fresh scout a focused question through `scout_project` or, with an
external grant, `scout_source`. The [scout contract](../domain/contracts.ts)
distinguishes a complete answer (`found`), a finding with explicit open
questions (`partial`) and a reason the scout could establish nothing
(`blocked`). Only the first two can add an external finding to `/sources`.
The host requires a successful read and attaches the references the scout
actually read. Its working transcript stays private.

When converting an earlier agreement into a map, the planner can ask
a scout to check a fact. External findings from mapping, grilling,
discussion and demo questions survive reconnects in `/sources`, even
when a private conversation ends. A continuing planning session gets
a refreshed ticket index when background research changes it.

**One question can need a prototype without needing a map.** In either
route a [fresh worker](../application/prototype.ts) receives one brief. The
interviewer receives the result. On the direct route, exploratory questions
stay with the current demo. A verdict travels with the exact artifact into
the proposal. On a map, the person reviews the decision before saving it.
Generated source, launch instructions and browser activity stay outside
the interview transcript.

**A decision ticket answers a question. A delivery ticket changes the product.**
The [decision map](../domain/planning.ts) records the destination, open questions,
their dependencies, and uncertainty that is still too vague to turn into
questions. The planner and the agent working on one decision get an
[index](../application/evidence.ts) of related tickets. Each saved answer
starts with the outcome. The index uses that first line, capped at 160
characters. Assumptions and scope exclusions stay explicit.

For example, the agent drafting a cancellation receipt might see
“Honor prepaid access.” If the receipt needs the exact cutoff, it can
[open the access ticket](../test/grill-lookup.test.ts) with
`read_planning_ticket({ id: "access" })`. The host supplies the project
and map revision. The agent receives the question, saved answer and
citations, or the reason an open question is waiting. It never receives
the earlier interview. Direct prerequisite answers arrive in full.
A dependent researcher can use `read_decision` to open the cited note
for a direct prerequisite. The note can suggest where to look. A new
finding still requires a primary source read in this research run.

The [planning workflow](../application/planning.ts) starts up to two
[research jobs](../application/research.ts) at once. Each gets a fresh
session with the same pinned release and the model settings from the
launching command. A result applies only if the question, destination,
notes and prerequisite answers still match. The host saves the updated
map and ticket together without replacing the active interview. A grilling
session keeps the details it looked up through follow-up questions and
reconnects.
A manual prerequisite gets a checklist. The workflow saves each accepted
decision and clears that interview. Newly discovered questions can keep
the map open.

### Where research goes

The [research skill](skills/engineering/research/SKILL.md) calls for
a cited Markdown note. The [`/wayfinder` skill](skills/engineering/wayfinder/SKILL.md)
links it from a ticket on a shared tracker and publishes a disposable Git
branch. This local edition keeps the note outside Git and publishes nothing.

A worker returns a short answer, Markdown and an ordered list of sources.
The Pi adapter checks that the worker read each source in that invocation.
The host checks numbered markers against the list and appends a source
section with file revisions or approved URLs. The reader still judges
whether a source supports a claim.

The [object store](../application/ports.ts) saves the note before the ticket
can resolve. The [local adapter](../adapters/objects.ts) stores one immutable
file per distinct note under
`$XDG_STATE_HOME/flow-machine/wayfinder/<project-hash>/objects/<sha256>.md`.
The state directory defaults to `~/.local/state`. Back up this directory
alongside the project's database. A cancelled or superseded write can
leave an unreferenced file.

Supply `objects` to `open` to change storage. Its `put(markdown)` returns
an immutable reference and `get(ref)` returns the Markdown. Both can be
asynchronous. An optional `localPath(ref)` can return a verified file path
for the operator to open. Scope the adapter to the project so an approved assignment
can carry the same reference into a fresh effort. Only the host resolves
references. The [interviewer and operator](../test/research-note.test.ts)
look up a ticket and the [delivery worker](../test/evidence.test.ts) can
open the decision captured with its assignment.

### Tickets

The host supplies a [ticket store](../application/ports.ts) scoped to a single
project and effort. The [workflow](../application/tickets.ts) creates and updates
decision tickets as the map settles. Delivery tickets appear on approval.
A revised draft leaves the approved breakdown in place until the person
accepts its replacement. The machine then retires removed tickets. Before
dispatch it reads the assignment back and checks it against the approved
text, dependencies and verification choice. Integration records the commit.
Edit tickets stay `integrated` while review is pending or blocked and become
`resolved` when the effort delivers. A final verification ticket stays
open until delivery, when it resolves against the delivered head. A new spec can be visible in `/spec` before the
new breakdown is approved. Existing references retain the spec that went
with their approved plan.

By default [SQLite](../adapters/sqlite.ts) saves the ticket changes and effort
checkpoint in one transaction. To replace it, pass a scoped `tickets` object
to `open`. Implement the [TicketStore port](../application/ports.ts) for ticket
CRUD, spec publication, saved plans and project-local assignment lookup.
A transaction must roll back if its callback throws. Use the same store on
resume. Separate databases cannot guarantee atomic commits across both
stores. A network tracker would need a separate synchronization design.

The spec writer can [open a cited research note](../test/research-note.test.ts)
by decision ID when the short answer leaves out a detail. The machine
includes only the index of settled decisions with notes in that tool's scope.
The [decision reader](../application/evidence.ts) gives the ticket writer,
implementer and spec reviewer a compact index of settled questions. They
can call `read_decision` with an ID to inspect the saved answer and its
sources. The host supplies the effort and snapshot. It includes exclusions
and explicit assumptions up front, even if the spec writer left them out.

### What becomes a document?

When a team settles a term like **Cancellation**, the interviewer captures
the definition while the conversation is fresh. A mapped answer carries
its own definitions. Discarding the draft or reopening the question removes
its contribution. The spec writer, ticket writer, implementer and spec
reviewer see the agreed language. An architecture decision record (ADR)
needs a real trade-off, a costly reversal and a choice that would surprise
a future reader. The interviewer asks before proposing one.
If two contexts propose the same term, name the context when asking to
withdraw one. A title alone works only when it identifies a single proposal.

Pocock’s [domain-modeling skill](../vendor/skills/engineering/domain-modeling/SKILL.md)
writes terms inline. Here, saving a plan must leave the repository alone.
The effort keeps the prose immediately and shows it at build approval.
Once authorized, the [document writer](../adapters/documents.ts) updates
`GLOSSARY.md` and adds numbered files under `docs/adr/` in an isolated
checkout. A project with `GLOSSARY-MAP.md` can direct the change to a
specific context. The first worker starts from that checked commit.
An unchanged definition needs no commit.

The interview is prose. The spec writer turns it into a Markdown document
explaining the problem, agreed behavior, rationale and boundaries. The
ticket writer turns that into smaller Markdown assignments. Their
[contracts](../domain/contracts.ts) keep the text intact in `body`. The
machine can show the proposed tests and schedule tickets using their
IDs and dependencies without parsing any Markdown.

For example, “keep access until expiry” belongs in the spec. “Give me
two tickets” guides the ticket writer. “Just a plan for now” means the
machine must wait for build approval. When the operator merges the
tickets, the product document can stay exactly as written. The
[reconnect tests](../test/decisions.test.ts) exercise those changes.

The spec writer gets the original conversation and the settled agreement,
including exclusions and citations. The machine saves that handoff first
so a failed spec call can retry without repeating the interview. The draft
includes proposed test interfaces. XState waits for agreement on that
draft before sending the spec and original conversation to the slicer.
A breakdown-only edit can reuse the agreed tests and previous tickets
on the same starting commit. Build approval covers the route,
starting commit, scope, delivery tickets, project documents, preparation, checks,
decision map, prototype evidence and process pin.

When the conversation refers to a project issue, the slicer can read
it in pages through a configured single-issue reader. T3 includes the
comments its connector returns and flags omissions. The fixed-project
GitLab reader provides only the title and description. The slicer has
no issue search or tracker actions.

For example, a shop wants to offer a welcome coupon. Can using it cost a
customer free shipping? Wayfinder asks Marketing to settle the discount
first. Once Marketing saves **$5 off a first order of $25 or more**, the
next interview can ask Fulfillment about a specific cart. **If $52 becomes
$47, does it still ship free?**

Suppose Fulfillment says yes. The spec can now require the original subtotal
for shipping and the discounted subtotal for payment. The two saved answers
settle what to build. The practitioner still reviews the spec and delivery
tickets before any worker gets a checkout.

### What did “keep B’s undo button” mean?

The [handoff](../application/evidence.ts) carries the verdict, demo report and
exact prototype commit. On `/map` and the corresponding decision ticket,
open the demo from its link. Delivery tickets show the prototypes for
the current approved plan. While the demo is open the interviewer can inspect
that specific artifact to answer questions. After a verdict, the spec
writer and implementation worker can use
`read_prototype` to list changed files and inspect one at a time. The
[Git adapter](../adapters/prototypes.ts) reads the pinned version even if the
checkout changes. Reopening a decision removes its old demo from the next
handoff. [The offline rehearsal](../test/decisions.test.ts) reconnects on
every message and follows a verdict through approval, delivery and review.

### Building independent tickets

The [scheduler](../application/implementation.ts) starts as many ready tickets
as the [budget profile](#choose-a-budget) allows. Each worker gets the
spec, one ticket and its own detached Git worktree. A checked candidate
holds its slot until it lands on the integration branch.
The [small change](../test/small-continuity.test.ts) route uses a separate
`smallBuild` binding with the implementation role’s model, skills and tools.
It keeps the interview through approval, restarts and clarifications.
The first checked candidate retires that transcript. Independent ticket
workers, reviewers and corrections always start fresh.

Suppose A and B are ready and C depends on A. As soon as A lands, C can
start from that commit while B is still editing. The workers never need
to message one another. The [PStack audit](../pstack-case-study.md#how-much-work-could-run-in-parallel)
shows how the dependencies themselves limit concurrency.

Only the machine advances the integration branch. By default the
[Git adapter](../adapters/git.ts) checks each worker commit in a clean
checkout. If another ticket landed meanwhile, Git combines the changes
and the adapter checks the resulting commit again.

**What if the batches cannot pass separately?** For a wide refactor,
[To tickets](skills/engineering/to-tickets/SKILL.md) recommends
introducing the new interface alongside the old one, migrating callers
in batches, then removing the old interface. When two or more batches
cannot stay green, the proposal marks the affected edits as
`verification: "deferred"` and includes one final ticket with
`verification: "integrate"`. Changing that choice requires new approval.

Ordinary tickets finish first. Marked batches can then land on the
local integration branch and unblock dependent batches without an
intermediate pass. They stay in the same effort. The last ticket depends
on every batch. The host runs the full check on the combined head before
review, without creating a synthetic commit. The [rename rehearsal](../test/deferred.test.ts)
interrupts the build after half a rename and resumes it from that commit.

When Git finds a conflict or the combined changes fail the intermediate
check, a fresh worker gets both changes in a disposable worktree. It can
see the approved tickets and the failure. Git rejects leftover conflict
markers and applies the ticket’s original check policy to the resolution.
If the worker needs a decision or cannot finish, the machine keeps the
original candidate for the next attempt.

If the final check reports a bad file descriptor (`EBADF`), an
`EEXIST` error from `epoll_ctl` or a SQLite disk I/O error, the machine
retries the same commit once in a clean checkout.
Another interruption pauses the build. A timeout, setup error or missing
executable pauses it immediately. Use `/checks` for the diagnostic and
`/resume` to retry.

If the full suite reports a defect after the tickets land, a [fresh debugger](../test/check-repair.test.ts)
gets the failing commit, diagnostics and approved scope. Its check tool
runs the full suite. The host verifies the new commit independently.
If the debugger stops without a candidate, `/resume` rechecks the original
commit before assigning another debugger. A passing check leads to review.
One repair commit is allowed per build, separate from the review correction.
If the suite still fails, `/resume` reruns it without commissioning more
edits.

**After a stop, use `/resume`.** A temporary Git error can retry integration
with the saved candidate. Private Git refs keep pending commits available across garbage
collection. SQLite records the intended branch update before Git performs
it, so recovery can recognize an update that already landed. The machine
removes abandoned worktrees marked for this effort when the turn finishes.

See the [three-ticket conflict rehearsal](../test/merger.test.ts),
[scheduling tests](../test/parallel.test.ts) and [process-kill rehearsal](../test/crash.test.ts).

We also tried this in a disposable subscription library with two live
Sol 6.2 workers on medium effort. We scripted the initial tickets and
reviewers to isolate recovery. Cancellation and undo both edited the same
line. The first worker reconciled them. A third ticket let customers undo
at the instant access expired. The full suite caught that boundary and
the second worker fixed it. Independent assertions on the delivered files
checked both sides of expiry. Neither recovery needed an operator decision.

### When delivery needs an answer

If the approved full check is `bun test` or `bun test --timeout N`, the
implementer can run a single visible `.test` or `.spec` file with `test_file`
in its checkout. The adapter selects the command. A focused pass leaves
the intermediate and final checks in place.

An implementer or the spec reviewer can ask for a decision. The
implementer’s instructions call for checking the agreement and available
evidence first, then recommending a choice and explaining the trade-off.
Ask “What would that check catch?” and the question stays open. A small
[discussion job](../application/dialogue.ts) looks at the saved evidence.
It can explain a choice, show it again or draft a new answer. Reply in
the conversation, review the proposed answer, then approve continuation.
You can replace your answer before continuing. Checked work is retained.
For instance, clarifying a requirement can send the same commit back
for review without dispatching a correction worker. A transient failure
still uses `/resume`. See the [worker question tests](../test/worker-question.test.ts).

### Reviewing the result

Pocock’s [implementation skill](skills/engineering/implement/SKILL.md)
ends by calling [code review](skills/engineering/code-review/SKILL.md).
When a worker has the whole change, its Pi tool `review_change` freezes
the edits in a local commit and runs the checks. It waits for two fresh
reviewers and returns their assessments to the worker. Both reviewers
are [children of the requesting worker](../test/acp-v2.test.ts). T3 groups
their labeled activity in the implementation thread. Reviews requested
directly by the machine appear under the main thread.

The machine acts on those findings only if the exact commit lands under
the same approval. If edits changed, the worker skipped the tool, or
parallel tickets had to be combined, the machine checks and reviews the
integrated result. Only the machine can assign a correction.

Automated review needs a nonempty text diff of at most 240,000 bytes,
including the summary of any [verified imports](#supply-a-ticket-with-an-upstream-release).
The applicable standards must fit in 24 UTF-8 files totaling at most
64,000 bytes. If either input falls outside those limits, the machine
keeps the full check result in `/checks` and points you to the branch for
manual inspection. Delivery stays blocked.

After the full check, the reviewers work in parallel on the same
cumulative diff. They receive individually checked and deferred commits
in separate lists, including the original worker commits when Git had to
combine parallel changes. Each reviewer works independently.
The Spec reviewer can consult saved decisions and inspect files at the
reviewed commit. Standards can discover additional conventions in
documentation at the original commit. Both use `read_review_file` to
list paths or read a single file. They cannot edit, run commands or
delegate. These reads use Git objects, so checkout edits stay out of review.

Ask “What did we actually check?” after delivery or “Why did this fail?”
at a blocker. The reply draws on the latest saved work, checks and reports.
Asking never runs a check or starts another worker. After an unsuccessful
correction, the reviewed commit and open findings are the starting point
for a separate effort.

- **Spec** receives the approved requirements, ticket criteria, check
  output and any citations, assumptions and prototype verdicts. Missing
  behavior and changes outside the agreed scope can block delivery.
  Each required correction quotes the spec, ticket, agreed test interface
  or expected behavior, or an approved clarification. For a standalone
  ticket the parent spec provides context only. The machine checks the
  quote. The reviewer judges whether the change violates it.
- **Standards** receives applicable `AGENTS.md` files and recognized
  contribution and style guides from the starting commit. A blocking
  finding cites the source document (`standardPath`) and its exact wording
  (`ruleQuote`). The affected file and hunk belong in `detail`. The machine
  verifies the quote against a supplied document or one the reviewer read
  in this invocation. The reviewer judges whether the rule applies. A
  vendored example alone does not establish a project convention.

The machine accepts both reports together after checking the branch still
points to the reviewed commit. One fresh implementer receives all reported
issues, including suggestions. It must address required changes. If only
suggestions remain, it can explain why it would leave the code alone.
After a correction the full project check runs again. Only reviewers
with findings to verify return, focused on those findings. A newly
approved answer also goes back to Spec, even if the implementer declined
an advisory change and the code stayed the same. `/reviews` identifies
the commit each reviewer examined. Remaining blockers stop delivery.
Further suggestions stay visible without starting another correction.
The result is a local `wayfinder/<id>` branch. Delivery ends there.
Publishing or merging through T3 takes a separate request.

State lives in `$XDG_STATE_HOME/flow-machine/wayfinder/<project-hash>/efforts.sqlite`,
defaulting to `~/.local/state`. The project hash identifies the canonical
Git root, or the project folder before Git setup. Keep the same preparation, checks
and source grants. The [session router](../../lib/session-router.ts)
looks up the pin through a [read-only query](../adapters/sqlite.ts) before
opening the effort. The [installed provider](../../scripts/wayfinder-provider.ts)
selects code only from the host's installation. Missing or incompatible
code stops resume. Restore the matching installation and Bun version.
The router never restarts the interview on a different release.

The implemented flow ends at a reviewed local branch. The [published
method][method] also covers retrospectives and PR publication. Those remain
separate follow-ups. This local tracker serializes access to each effort. Shared tracker
claims across teams and portable release distribution are future work.
The [lifecycle tests](../test/lifecycle.test.ts) exercise plan approval,
local delivery and review.

## Further reading

The [Wayfinder vision](../VISION.md) asks how much of the method a person
needs to learn before using it. The [runtime skills](../vendor/README.md)
explain which of Pocock’s instructions each agent receives.

Start with the [operator experience spec](../operator-experience.md) to see
which decisions stay with the practitioner. The [0.57.0 audit](../operator-audit-0.57.0.md)
records the gaps identified at that release. The [pinned source material](README.md)
documents Pocock’s method.

The [PStack case study](../pstack-case-study.md) follows a planning effort
through two failed drafts and a release change. The operator could pick
up at spec drafting without repeating the interview.

The [analytics pilot](../analytics-pilot.md) compares this interview with
giving the same request to Codex directly. It informed the
[Flow Machine SDK v1 design](../../docs/sdk-v1.md).

[method]: https://github.com/mattpocock/skills/blob/688f28b1fffc493a91d0d92f4a41ec1a8a853194/skills/engineering/ask-matt/SKILL.md
[boundaries]: https://github.com/mattpocock/skills/blob/688f28b1fffc493a91d0d92f4a41ec1a8a853194/skills/engineering/ask-matt/PHASE-BOUNDARIES.md
[wayfinder]: https://github.com/mattpocock/skills/blob/688f28b1fffc493a91d0d92f4a41ec1a8a853194/skills/engineering/wayfinder/SKILL.md
[implement-spec]: https://github.com/mattpocock/skills/blob/688f28b1fffc493a91d0d92f4a41ec1a8a853194/skills/engineering/implement-spec/SKILL.md
[t3]: https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-acp.md
