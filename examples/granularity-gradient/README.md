# Granularity gradient

Can a planner refine the next few items while leaving distant work coarse?
This experiment maintains an ordered backlog. The only persistent effect is
a local SQLite write. No worker executes the items here.
The separate [orchestrator](../orchestrator/README.md) consumes ready
items. An approved patch archives its item as `reviewed`. Use `get <id>`
to find its delivery reference. Integration remains a separate decision.

## Use it

Run from the [repository root](../../README.md). The backlog starts empty.
Only `maintain` needs a model, and an empty backlog with no instruction skips
even that call.

```sh
export PI_PROJECT=my-project
gradient() { bun examples/granularity-gradient/cli.ts "$@"; }

gradient list
gradient add "Download invoices for a selected month as CSV"
gradient maintain --dry-run "Keep the first release to one month per download."
gradient maintain "Keep the first release to one month per download."
gradient inspect
gradient ready
```

`--dry-run` evaluates the request and shows a preview. Running it again without
the flag makes a new request, so the proposal may differ. To start from prose,
use `gradient maintain "Add an intent to ..."` with your own instruction.

The host reads `PI_PROJECT` once when opening the store. Unset or blank means
`default`. Each project has independent numbering, order and revision in the
same database. The model receives no project argument, database handle, SQL
tool or environment access. Namespaces separate data for this CLI. Anyone with
access to the SQLite file can still read all projects.

Set `PI_GRADIENT_DB` to override the default file at
`$XDG_STATE_HOME/pi-xstate/gradient.sqlite` (normally under `~/.local/state`).

## The planner

`PI_PLANNER_MODEL` overrides `PI_MODEL` for `maintain`. The delivery supervisor
reads the gradient without running the planner.

The [XState machine](machine.ts) loads one project revision. It injects
[SKILL.md](SKILL.md) as the planner's system prompt and gives Pi Agent Core
one [code-mode tool](tools.ts). The [Pi sandbox](https://github.com/earendil-works/pi/blob/main/packages/codemode/README.md)
runs JavaScript against a private copy of the backlog. One script can inspect,
revise and recheck items across several calls.

```text
inspecting → planning → deciding → committing → saved
    │                       ├──→ preview
    └──→ unchanged ←────────┘
```

The [Scrum pattern](https://sites.google.com/a/scrumplop.org/published-patterns/value-stream/product-backlog/granularity-gradient)
ties detail to proximity to execution. Here position is a proxy for proximity.
The following targets are experimental and advisory.

| Position | Target | Example |
| --- | --- | --- |
| 1–3 | `ready` | Export one month, with observable acceptance criteria |
| 4–7 | `outcome` | Let users select invoices to export |
| 8 onward | `intent` | Support other accounting systems |

`inspect` reports gaps. A short backlog might have only one near-term item.
Keep distant work coarse even if that leaves a gap. A `ready` item must have
nonblank criteria. The host cannot verify that they express the right product
decision. In a live test, the planner kept the second item as an intent when
explicitly told it was distant.

The final structured response contains `action` (`apply` or `hold`) and
`summary`. A hold discards all staged edits. A failed script discards that
script's edits, allowing a correction. The host validates the proposal and
saves a changed backlog in one atomic statement only if the revision still
matches. A concurrent edit causes a conflict. Rerun against the latest state.
Each project is a JSON snapshot in SQLite, intended for small backlogs.

## Direct operations

The CLI and sandbox use the same [operations](gradient.ts). CLI edits also
accept `--dry-run`. In the sandbox call `await tools.list({})` and use object
arguments such as `await tools.get({id: 1})`.

| Command | Behavior |
| --- | --- |
| `list`, `ready`, `inspect` | Show active items, ready items or position gaps |
| `get 1` | Look up an item and its ancestors, including archived parents |
| `add "Title"` | CLI shorthand for creating an intent |
| `create '{"title":"Title","kind":"outcome"}'` | Append an item |
| `revise '{"id":1,"kind":"ready","criteria":["A CSV downloads"]}'` | Update supplied fields |
| `refine '{"id":1,"children":[{"title":"First slice"},{"title":"Remaining scope"}]}'` | Archive the parent and insert ordered children in its place |
| `reorder '{"id":2,"position":1}'` | Move an active item to a one-based position |
| `retire 2` | Archive an obsolete item |

Run `bun test ./examples/granularity-gradient` offline. Tests use temporary
databases, real code-mode scripts and Pi's fake provider.
