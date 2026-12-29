# How a harness gets its instructions

Suppose a team adds “Preserve leading zeroes in account IDs” to
`backend/AGENTS.md`. Should a reviewer pick up that rule on its next job?

**The rule takes effect when the project adopts a harness that includes
it.** The release contains the file's text. Running that reviewer in
another worktree preserves the rule. Editing the file leaves existing
releases alone.

## What a release contains

By default, the [authoring command](../../scripts/compose.ts) reads each `--agents FILE`
and `--skill NAME` or explicit `SKILL.md` path. A name resolves under
`.agents/skills` in the author's current directory. Installing a skill
makes it available to the author. Selecting it pins the whole file.
Linked references, scripts and tool permissions require separate decisions.

The SDK [assembles the system prompt](core/prompt.ts) in this order.

1. Selected project guidance, in the order supplied.
2. Injected skills in order, available skill descriptions and any manual skill chosen for this turn.
3. Role instructions, including local overrides.

The [prompt recipe](prompts/index.ts) versions those ordered components
alongside the model selection policy, tool definitions and response schema.
The [harness](core/types.ts) adds permissions, context rules, limits and
the contracts that check the input and result. A composition binds that
harness to a workflow slot.

The [Agent Core adapter](pi/index.ts) passes the prompt, permitted tools,
history and current input to Pi. It uses the selected text from the
release. Changing the working directory alone cannot change those
instructions.

## Preview and capture workspace instructions

Suppose your checkout at `./project` has a `backend/` directory and an
installed skill named `ids`. From this repository, install the optional
[discovery adapter](../../scripts/pi/discover.ts) once and preview the list.

```sh
(cd scripts/pi && bun install --frozen-lockfile)
bun scripts/compose.ts --discover ./project --cwd backend
```

The preview lists relative guidance paths and each skill's name,
description, path and `disableModelInvocation` flag. Review the files
you plan to trust. To put the project rules and the ID skill into the
reviewer's system prompt, run the following commands.

```sh
d=$(mktemp -d)
bun examples/review/cli.ts definition > "$d/base.json"
bun scripts/compose.ts "$d/base.json" review \
  --discover ./project --cwd backend --inherit --skill ids > "$d/release.json"
```

- `--inherit` appends the guidance Pi selected from the root through
  `backend/`, broadest first. Existing guidance comes first and explicit
  `--agents FILE` entries come last. Omit `--inherit` to select skills alone.
- `--skill ids` embeds the complete `SKILL.md`, even for a manual skill.
  Repeat the flag to choose the order. Discovery looks under the root's
  `.agents/skills/` and `.pi/skills/`. Pi requires a description. Two
  different files declaring the same name make discovery fail. To choose
  a specific file, use the explicit path form without `--discover`.
- Preview and capture each read the workspace afresh. Capture stores text
  in the existing harness fields. Moving the checkout preserves the ID.
  Editing selected text changes the next build. Rebuild from the base
  definition to avoid appending the same instructions twice.

Use discovery only with a trusted checkout. Pi can read guidance above
the selected root before the adapter filters the result. Only paths
inside the root whose targets also stay inside it qualify for discovery.
Use explicit files when you need to limit which files the authoring
command reads.

The [offline reviewer test](../../scripts/discovery.test.ts) removes the
checkout and verifies the exact system prompt sent to Pi Agent Core.
Running the release needs neither the checkout's instruction files nor
the discovery package.

## When a skill reaches the model

Take the same `ids` skill from the example above. How often does this
particular job need its instructions?

| Choice at composition | Who decides | What the model receives |
| --- | --- | --- |
| `--skill ids` | Author | The full file in every system prompt for that slot |
| `--available-skill ids` | Model | Name and description first, then the pinned file if it calls `load_skill` |
| `--manual-skill ids` | Person | The file in the system prompt for the turn they select it |

**A reviewer checks IDs every time.** Inject the skill. The reviewer
has no tools and no person at the keyboard during a run.

**A worker sometimes touches IDs.** Give the [worker](../../examples/orchestrator/README.md#let-the-worker-request-a-skill)
a reader in its base definition with `definition --skill-reader`, then
compose with `--discover ./project --available-skill ids`. Each lookup
spends a tool call. The [reader](pi/index.ts) accepts only available
names from this harness. It has no filesystem access. Discovery rejects
this mode for skills marked `disable-model-invocation: true`.

**A person wants a skill for one turn.** In a host with a skill picker,
compose the slot with `--discover ./project --manual-skill ids`. The host
passes `manualSkill: "ids"` to [`executePi`](pi/index.ts) for that turn.
The adapter looks up the pinned body and includes it in the system prompt.
The delivery and standalone review examples have no interactive picker.

The two optional modes require discovery for CLI selection. Each
`skillCatalog` entry pins a name, description, mode and body. The
[recipe](prompts/index.ts) stores the body by component ID, just like
an injected skill. Changing the mode changes the harness ID. Choosing
a manual skill for one turn leaves that ID alone. The host decides
which tools and human controls it supplies. A release cannot add either.

## What to reuse from Pi

The worker runs on Agent Core. The Coding Agent SDK exposes discovery
functions that the authoring tool uses without creating a session.
The discovery adapter has a separate lockfile and TypeScript project.
That keeps the SDK's message types and dependencies local to the adapter.

| Need | Pi Coding Agent SDK | What the host still decides |
| --- | --- | --- |
| Find project guidance | `loadProjectContextFiles` | Which directories and files are trusted |
| Find installed skills | `loadSkills` or `loadSkillsFromDir` | Which sources and versions to accept |
| Advertise skills | `formatSkillsForPrompt` uses file paths | Flow Machine advertises names that resolve to pinned bodies |
| Configure a Pi session | `ResourceLoader` or `DefaultResourceLoader` overrides | Which resources reach the session and when they can change |

When upgrading the [discovery SDK](../../scripts/pi/package.json), check two
behaviors we verified in 1.11.0.

- Guidance discovery reads the agent directory and walks ancestors above
  the worktree. Filtering the result controls what reaches the model.
  Restricting file reads requires constraining discovery itself.
- Skill discovery returns metadata and paths. Pi's native skill command
  reads the file later. A path alone cannot identify the text that ran.

[Wayfinder](../../wayfinder/vendor/README.md) takes another approach.
Its [release builder](../../wayfinder/release.ts) selects vendored skill
files directly. Each job gets its own instructions. An implementer can
request the supporting codebase design skill via `load_skill`.

## When a workspace snapshot would help

A shared interface earns its place when the
same release must inherit different rules in different repositories.
The host would supply one operation. Given an authorized scope and a
workspace, return the ordered documents and their content IDs.

| When | What to keep |
| --- | --- |
| Publish | Pin the discovery scope, ordering, activation rules and fixed components in the release. |
| Start a project | Capture the selected text, relative sources and digests once for the project. |
| Start a worker | Capture the same information from its assigned checkout before the worker edits files. Keep it with the invocation. |
| Resume or rotate a session | Reuse that snapshot. If it is missing, surface the problem instead of silently reading changed files. |
| Run | Record the snapshot ID and which skills were loaded. Keep raw project text out of trace events. |

The [context policy](core/context.ts) governs history and projected data
such as a brief. Appending a brief supplies data. Inheriting an instruction
file lets the workspace direct the agent. The release must specify which
sources it trusts. Hold the captured guidance fixed when comparing harnesses.
