# Comparing harness releases

Can we get the same tested subscription change with fewer tokens? Within
each comparison, runs start with the same four tracked files, user request
and interview answer. Each must produce a plan, stop at plan-only
approval, then build cancellation and undo on two successive commits.
We reopen the effort between commands.

The 17 recorded attempts used five roles, with one combined reviewer.
That design dates to release `0.46.0`. The [current runner](test/compare.ts)
uses an interview that includes Ask Matt, bringing
the shared library to nine skills. The runner exercises the spec route
and checks separate spec and standards reports. Its graph and verifier
have new identities, so the evaluator keeps
those measurements separate from this study.

## Tokens per verified change

Count every attempt, including interviews that stop early and work that
returns from review. Divide the sum by the number of independently verified
changes for that model, workload, graph and composition. A failed group
keeps its total spend and has no per-delivery value. Corrections already
appear in the attempt's usage and are counted once.

```sh
bun wayfinder/test/delivery-cost.ts
bun wayfinder/test/delivery-cost.ts runs.jsonl
```

### Preloading versus loading on demand

**Preload the skills a role always uses.** On this task, loading them on
demand reduced total tokens by 1.1% but increased fresh input by 19.4%.
Every attempt passed independent verification. These are averages per
verified change, rounded individually.

| Profile | Composition | Verified | Fresh input | Cached input | Output | Total | Model calls |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Preloaded (`keyed`) | `b6a8a485` | 3/3 | 16,369 | 22,010 | 2,651 | 41,030 | 14.7 |
| On demand (`lazy`) | `f66313f3` | 3/3 | 19,539 | 18,258 | 2,796 | 40,593 | 16.3 |

All 18 skill reads succeeded. Each of the six interview jobs made two
reads and each of the six workers made one. Interviews alone accounted
for 8,969 of the 9,512 extra fresh tokens. The interview went from one
model call per answer to two. A better candidate for loading on demand
would be a reference that only some tasks need.

We ran two batches in parallel, starting one with `keyed` and the other
with `lazy`. Each switched profiles twice, for three attempts per profile.
All used Sol 6.2 medium, graph `d048e91d` and workload `0fe884b4`.
The scripted answer now specifies that cancellation works after expiry
and that repeated operations preserve values. Earlier trials left those
points ambiguous, so we keep them in a different workload. Further
clarifications count as stopped attempts in this two-message test.

Only the interview and implementation harnesses changed. The spec
(`82f30749`), ticket slicing (`83d2a447`) and review (`96b80a4e`)
bindings were identical. Both profiles used the same project context,
connection policy and independent verification.
The subsequent session guard rejects a different composition after
installation, so rebuilding now produces a different graph ID.

### Reusing the Pi connection

Graph `4d5b0b64` uses a process-scoped Pi session ID and full WebSocket
requests. Each job starts with its own tools and messages. The harness
controls cache affinity. The Pi adapter controls the connection and
releases it when the effort closes. The runner reopens the effort between
commands, so the two interview calls use separate connections.

Both attempts passed on the same two-ticket fixture with Sol 6.2 medium.
The all-skills run included an extra implementation and review to strengthen
the tests against mutation. One run each cannot tell us how often that
will happen.

| Skills | Composition | Fresh input | Cached input | Output | Total | Calls | Seconds |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Role-specific (`keyed`) | `106683b4` | 17,210 | 10,513 | 2,561 | 30,284 | 11 | 72.4 |
| All eight (`shared`) | `3d35de7f` | 47,690 | 114,581 | 3,442 | 165,713 | 22 | 103.7 |

**The highest cache hit rate still used 2.8 times as much fresh input.**
The role-specific run served 37.9% of input from cache, all on follow-up
calls during implementation.

The all-skills run served **70.6% of input from cache**. Of 114,581 tokens
read from cache, 97,173 came on follow-up calls within a job. The other
17,408 came on the first calls of the second worker, the corrective worker
and the repeat review. Every first encounter with a different role was
cold. The evidence supports reuse within the same role. We saw no cache
benefit from sending unrelated skills to every role.

For these runs, `runs[].initialCacheRead` records cache reads on the first
provider call of each job. We matched the raw provider counts to each
job's metered total. Earlier measurements lack this detail. A first-call
hit shows reuse from outside the current job, without identifying the
source of the cached tokens.

### Earlier runs with independent connections

On graph `6d78bd70`, counting the stops and rework reduced the observed
fresh-input advantage of `paired` over `reference` from 63% to **30%**.
The same task produced one verified change per profile. Differences in
attempt counts make this a record of spend, too small to predict a winner.

| Profile | Verified / attempts | Fresh input | Cached input | Output | Total per delivery |
| --- | ---: | ---: | ---: | ---: | ---: |
| reference | 1 / 3 | 108,487 | 19,968 | 4,479 | 132,934 |
| paired | 1 / 2 | 76,033 | 0 | 6,193 | 82,226 |
| keyed | 1 / 1 | 33,871 | 0 | 2,738 | 36,609 |
| shared | 1 / 1 | 114,325 | 0 | 2,557 | 116,882 |

## What the first successful runs showed

**Send less context first.** On the same two-ticket task, `paired` used
63% less fresh input than `reference`, even though the reference served
16% of its input from cache. Both passed the independent checks. Pairing
edits with checks was one of three changes, so we can't attribute the
savings to that instruction alone.

These four runs passed on graph `6d78bd70`, workload `e0267466`, with
Sol 6.2 at medium. IDs are SHA-256 prefixes. Each row is a single run.

| Profile | Composition | Fresh input | Cached input | Output | Total | Calls | Seconds |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| reference | `86774361` | 75,743 | 14,336 | 3,203 | 93,282 | 28 | 117.3 |
| paired | `4a46edca` | 27,733 | 0 | 2,625 | 30,358 | 11 | 74.7 |
| keyed | `ec911df0` | 33,871 | 0 | 2,738 | 36,609 | 13 | 74.4 |
| shared | `228132b0` | 114,325 | 0 | 2,557 | 116,882 | 16 | 75.5 |

Pi reports fresh input separately from cache reads. Add both, cache writes
(zero here) and output including reasoning to get total tokens. The budget
counts the total. Billing depends on the provider. Elapsed time excludes
project setup and external verification.

The two workers accounted for 32,154 of the 48,010 fresh input tokens
saved. Their combined fresh input fell from 48,753 to 16,599. Both workers
in each verified run saw a failed check and then a passing check.

You can see what was held constant in the recorded IDs. Moving from
`reference` to `paired` changed the interview, spec and implementation
harnesses. Ticket slicing (`26f21fe0`) and review (`c9eac0d9`) kept their
exact bindings. The graph stayed the same. Existing efforts keep the
entire composition they opened with.

For fresh input and elapsed time, `paired` and `keyed` form the observed
Pareto frontier. A 0.3 second lead is too small to pick a speed winner.
At the observed volume the all-skills prefix would need **75.7% of input
served from cache** just to match the fresh input of `paired`. A common
developer text and a request-body key alone gave us no such guarantee.

### What didn't finish

The first nine [observations](measurements.jsonl) include every attempt, in order.
They used 491,423 fresh input tokens, 35,840 cache reads and 23,761 output
tokens (551,024 total). The two earliest trials have only aggregate cache
counts. The workload ID confirms two messages for all nine attempts.

* Two reference interviews asked whether cancellation applied after expiry.
  The original runner stopped at the extra question (19,707 and 19,945
  tokens). The passing reference needed only the original two messages.
* A second `paired` run used 51,868 tokens. Review identified a missing
  mutation check, then blocked on whether repeated cancellation must
  preserve object identity. The fixture checks value equality. The run
  never reached independent verification.
* On earlier graph `09800fb0`, `snapshot` failed verification (115,309)
  and `focused` produced an empty correction (67,064). We then gave review
  the checked commit IDs. Those trials cannot isolate the effect of skills.

Keep `reference` as the default. Try `keyed` on small trusted projects.
We need repeated runs across tasks to compare reliability and tokens per
verified change. The recorded hashes identify the builds measured here.
The newer graph includes both the connection change and an SDK fix that
captures the validated process snapshot for cache routing.

## What changes between runs

The first five profiles build on each other. Both `shared` and `lazy` start
from `keyed`. These are shortcuts for authoring a composition. The machine
executes the saved bindings, including on resume.

New releases request process affinity during interview, scouting, spec
writing, ticket drafting, direct small builds, map surveys and decision
interviews in every profile. Each map question keeps its own conversation.
Scouts start fresh. The key lets the provider reuse the prefix as a scout
reads successive passages without giving it the parent's conversation.
Use `tuning: { planningCache: "default" }`
for an unkeyed planning control. This leaves the skills, file access and
other roles unchanged. The earlier experiments above used their original
profile defaults.

| Profile | Change |
| --- | --- |
| `reference` | Each job gets its own skill text and reference files. The model requests file listings and reads. |
| `snapshot` | Supply small project files to the scout, spec writer and each implementation worker at job start. |
| `focused` | Keep the assigned skills. Omit the ADR, glossary, testing and mocking appendices. |
| `paired` | Ask workers to send the test edit and check together, wait for failure, then send implementation and check together. Pi executes tools sequentially. |
| `keyed` | Extend process affinity to the remaining roles. The Codex adapter can also reuse a connection while the effort is open. |
| `shared` | Put the full skill library before every job, followed by the active role's instructions. |
| `lazy` | Preload each role's primary skill and offer supporting skills by name through `load_skill`. |

### What loads on demand

The interview starts with `grill-with-docs`, which tells the agent to read
`grilling` and `domain-modeling`. A worker starts with `implement`, which
asks for `tdd` when possible. Those three supporting skills are the entire
on-demand catalog, scoped to their respective roles. The primary skills
that disable model invocation stay under machine control. Spec writing,
ticket slicing and review keep their original prompts and permissions.

The release pins each body and description. The initial prompt includes
the names and descriptions. The Pi adapter answers a request from the
saved catalog, without searching the project or the user's installed
skills. Each request spends a tool call. A fresh job has to ask again.
This matters when the primary instructions already ask for the supporting
material on every invocation.

### What was actually shared

In `shared`, the first 26,134 UTF-8 bytes of developer text matched across
all five jobs. The eight skills come first, then the local version and the
role-specific instructions. Pi 1.11.0 places all that text in one message.
Capturing the Sol 6.2 request before sending it revealed an earlier difference.

| Jobs | First input item | Next |
| --- | --- | --- |
| Interview, spec, ticket slicing | Tool definitions for list and read | Developer text |
| Implementation | Tool definitions for list, read, write, edit and check | Developer text |
| Review | Developer text | Review evidence |

Each role also has a different structured output schema. [OpenAI's cache
guide](https://developers.openai.com/api/docs/guides/prompt-caching/)
explains how tool definitions, schema and message boundaries can affect
prefix reuse. The common text alone doesn't establish an identical rendered
prefix. The reviewer in this experiment had no tools. Current reviewers
can inspect pinned project evidence, so a new run needs its own measurements.

The first adapter set only `prompt_cache_key` on the request body. In a
separate three-call check with the eight skills, fixed schema and no tools,
that produced zero reported cache reads. With a stable Pi session ID and
plain WebSocket transport, the first request was cold and **both follow-ups
read 5,632 of 5,803 input tokens from cache**. The first follow-up changed
the role suffix. Each request had a different user message. Pi reported
one connection, three full requests and no continuations. The check changed
both session routing and connection reuse and cannot separate their effects.
These six diagnostic calls are excluded from the delivery benchmark.

### Does planning need an open connection to reuse input?

**No, in this replay.** A stable Pi session ID recovered the same prefix
even when we closed the socket after every request. The provider reused
input across changes in instructions, tools and output schema.

The [replay](test/planning-cache.ts) runs an interview, a correction, a
spec and ticket drafting through the machine with scripted replies.
It sends those four frozen requests to Sol 6.2 at medium effort. Only the
planning harnesses change cache policy. Each comparison uses plain
WebSocket and the full history. The request body hashes match at each
position after removing `prompt_cache_key`.

| Pi session | Socket handling | Fresh input | Cached input |
| --- | --- | ---: | ---: |
| No key | Fresh | 21,918 | 0 |
| Process key | Reconnect each time | 7,305 | 14,613 |
| Process key | Reuse one connection | 7,305 | 14,613 |

Both [runs](planning-cache.jsonl) gave the same counts in opposite orders.
The first request was cold. With a key, the second interview read 4,528
cached tokens, the spec read 4,486 and ticket drafting read 5,599.
Pi reported four connections in the reconnect case and one in the reuse
case, with no fallback or previous-response continuation in either.
Pi supplies both a body key and session headers, so this comparison
cannot attribute the benefit to either field alone.

All 24 live responses requested tools. The replay stopped at that first
response, executed no requested tools and kept the scripted replies for
later prompts. It measures input reuse, not plan quality, end-to-end
cost or how long the cache survives a human pause.

To repeat the probe, each command spends tokens on 12 model requests.

```sh
bun wayfinder/test/planning-cache.ts --live
bun wayfinder/test/planning-cache.ts --live --reverse
```

### What happened with live tools and restarts?

We repeated a request for a terminal reading list through the ACP backend.
Both runs started with the same code and three operator messages on Sol
6.2 medium. We reopened the effort in a new process for each message,
test confirmation and plan approval. We kept the prompt version text
fixed. Both runs saved two tickets with CLI tests and documentation.
Add and list come first, then finish by title. Neither started a build.

| Planning policy | Composition prefix | Calls | Fresh input | Cached input | Output | Peak input |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Unkeyed | `aa838b54` | 10 | 67,687 | 0 | 4,536 | 16,972 |
| Process affinity | `0666494a` | 12 | 20,104 | 63,851 | 4,929 | 17,510 |

The first requests after reopening for clarification, revision and ticket
drafting read 4,948, 7,584 and 14,812 cached tokens respectively. The
pauses lasted 8–14 seconds. Saving the plan needed no model call.

**Fresh input fell 70% while total input rose 24%.** In the keyed run,
the spec writer repeated the scout’s file listing and three reads. Both
runs included the scout. We measured one live effort per policy on different
builds, so the controlled replay above is the stronger test of cache
behavior. These runs show what reached the model in practice. They do
not establish a price reduction or a smaller context window.

### Try a release

Keep `reference` for planning affinity with file reads on demand.
Set `WAYFINDER_PROFILE=keyed` in the ACP provider environment for a new
effort if you also want the other roles keyed and project snapshots. Snapshot
profiles automatically send eligible tracked text, **including uncommitted
changes** during planning. Only use them with trusted projects. The adapter
limits the index to 16 paths and the projection to 12,000 bytes. It skips
hidden, ignored, linked, untracked and unsupported files. Credential
detection is heuristic. Larger projects retain the normal file tools.
Workers always start from committed code in isolated worktrees.

An author can vary reasoning for one job without changing the machine.

```ts
const tuning = {
  profile: "paired",
  reasoning: { interview: "medium", specReview: "high" },
} as const;
const app = open({ ...options, tuning });
```

That example changes only the spec reviewer from the medium default. All
live runs here used `gpt-6.2-sol` at medium. The [release tests](release.test.ts)
check the affected harness IDs, process pinning and cache isolation.

## Reproduce the comparison

Run from the repository root with Bun, Git, Node 22.13+ and the host Pi
Codex login. The following command uses live inference. It approves work
only in generated temporary projects. Generated checks run locally with
Node's permission flags. Use a trusted environment.

```sh
bun wayfinder/test/compare.ts keyed lazy lazy keyed keyed lazy > runs.jsonl
bun wayfinder/test/delivery-cost.ts runs.jsonl
```

The [runner](test/compare.ts) invokes the same application that serves ACP
directly, excluding UI latency. Each line includes graph, composition,
harness and workload digests, model calls, token counts, worker check
outcomes and the verification result. Each job records attempted and
successful skill loads. The runner exits nonzero if any attempt fails.
Keep the failed rows in the analysis. Use `bun test ./wayfinder` for
offline tests without model calls.

The [external verifier](test/benchmark.ts) inspects commit ancestry, changed
paths, branch and worktree state. It runs the code from each commit, checks
immutability and access around five expiry points, and deliberately breaks
behavior to check whether the generated tests fail. A check going from red
to green is a separate observation. It does not establish the cause of
the first failure.
