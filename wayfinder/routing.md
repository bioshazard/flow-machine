# How small can the implementation worker be?

We asked a workflow to add cancellation and undo to a subscription library.
Customers should keep paid access. They can undo a cancellation until the
paid period expires. One important test is what happens at the exact moment
of expiry.

**All nine attempts that reached a worker passed independent verification.**
Luna medium finished the job for about 40% of the estimated cost of running
Sol everywhere. It took about 48 seconds longer on average. With only two
or three tries per configuration, these are candidates for a larger test.

| Configuration | Verified | Mean seconds for verified runs | Needed a correction | Estimated cents per verified change |
| --- | ---: | ---: | ---: | ---: |
| Sol everywhere | 2/2 | 80.9 | 0/2 | 6.71 |
| Mixed, Sol worker | 2/2 | 100.7 | 1/2 | 5.32 |
| Mixed, Luna medium worker | 3/3 | 128.6 | 2/3 | 2.67 |
| Mixed, Luna xhigh worker | 2/3 | 176.5 | 2/2 | Unknown |

The first xhigh attempt stopped at the Terra interview. The provider reported
no usage and the trace cannot establish why. We kept the failed attempt.
The two completed xhigh runs averaged 3.06 cents of metered usage. The
entire configuration has no reliable cost per delivery. The time column
excludes that early failure so it cannot make a slow worker look fast.

## What changed

We used the workflow from release `0.53.0`
with the same preloaded skills, process cache policy (`keyed`), fixture,
two user messages and verifier. The mixed route used Terra 6.1 for intake
and both reviews, Sol 6.2 for the spec and implementation, and Luna 6 for
ticket slicing. Everyone started at medium effort.

* **Same release, different installation.** Sol everywhere and the mixed
  route share composition `21afb3df`. The concrete models changed.
* **Change one job.** Routing implementation and its corrections to small
  produced `ef3a90e5`. Raising only that worker’s effort produced `59f4f0f8`.
  The ticket slicer still used Luna medium.
* **Keep the evidence.** The [ten attempts](routing.jsonl) record the
  harnesses, models, effort, calls, checks and usage for every job.
  The two initial sequences ran concurrently in reverse order. We added
  one xhigh and one medium attempt after the early failure. Timing includes
  provider latency and contention.

The [runner](test/compare.ts) requires an interview, a plan-only approval
with no build branch, then an authorized build. The [verifier](test/benchmark.ts)
checks commit ancestry, both reviews, hidden behavior at each boundary and
whether the submitted tests catch deliberately broken implementations.
Both initial tickets showed failing then passing checks in every completed
run. Some corrections had only passing checks. The stricter `redGreen`
field includes those additional jobs.

## Where the tokens went

Mean tokens per verified change, rounded independently. All cache writes
were zero. The last row covers the two metered attempts only.

| Configuration | Fresh input | Cache reads | Output including reasoning |
| --- | ---: | ---: | ---: |
| Sol everywhere | 18,456 | 21,693 | 2,801 |
| Mixed, Sol worker | 21,641 | 27,076 | 2,843 |
| Mixed, Luna medium worker | 24,710 | 33,556 | 3,292 |
| Mixed, Luna xhigh worker | 28,555 | 39,149 | 5,812 |

The cheaper configuration used more tokens. The [offline report](test/routing-cost.ts)
prices each job using Pi AI 1.11.0’s Codex catalog, including cached input.
These estimates compare model usage. A subscription bill may differ.

## Replay the same worker job

Did the worker save money, or did it get easier tickets? The first experiment
let the models write the plan each time. This [second experiment](replay.jsonl)
held the plan and starting code fixed.

**Luna medium is the first profile I’d try on another tightly scoped ticket.**
It averaged 0.8 seconds more than Sol medium and cost about one nineteenth
as much at catalog rates. All 16 attempts passed independently on the first
candidate. Every trace showed a failed check followed by a passing one.

| Worker | Passed | Mean seconds | Estimated cents per pass | Fresh input | Cache reads | Output |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Sol 6.2 medium | 4/4 | 18.7 | 1.147 | 10,551 | 44,455 | 2,034 |
| Terra 6.1 medium | 4/4 | 26.1 | 0.538 | 10,359 | 45,008 | 1,786 |
| Luna 6 medium | 4/4 | 19.5 | 0.060 | 10,425 | 41,124 | 1,921 |
| Luna 6 xhigh | 4/4 | 30.0 | 0.086 | 11,673 | 44,860 | 3,625 |

Tokens are totals for four jobs per row. Cache writes were zero. Time includes
worktree preparation, the worker, project checks and independent verification.
The two processes shared the host and provider. A subsecond difference is
too small to establish which model is faster.

On these averages, Sol medium and Luna medium form the cost and time frontier.
Luna xhigh used 89% more output tokens than Luna medium without gaining a
pass. Two small tickets cannot establish relative reliability on harder work.
The 95% cost reduction applies only to the worker. The full workflow above
also pays for planning, reviews and any corrections.

We used the implementation from release `0.54.0`
with composition `bc23487f` and harness `6859c2e4`. Only the consumer’s
large model profile changed. All eight runs of each ticket shared its first
request digest, `c5862903` for A and `9322d72f` for B.

The [fixture](test/replay-fixture.ts) encodes the agreed requirements and
grants local build approval only for the disposable project. Ticket A adds
cancellation. Ticket B adds undo on top of a fixed, independently checked
cancellation commit. Even if one worker fails A, it gets exactly the same B
as everyone else.

The [runner](test/replay.ts) invokes the installed `implement` harness once
per ticket in a fresh worktree. It uses the same tools, skills, Pi adapter
and project check as the full workflow. No interview, reviewer or correction
turn gets a chance to change the result. The [verifier](test/benchmark.ts)
tests the committed files in isolation and checks that the submitted tests
detect deliberately broken versions.

The [report](test/replay-cost.ts) checks one composition, harness, approval
revision and verifier. For each ticket it compares the parent commit, job
digest and first Pi request digest across profiles. The request covers
messages, tools and schema. The harness identity covers instructions and
skills. Each attempt gets its own cache key. Later calls depend on the
worker’s edits and tool results.

Reprice the saved rows offline with the locked dependencies.

```sh
bun wayfinder/test/replay-cost.ts wayfinder/replay.jsonl
```

To repeat the live comparison, use a Codex login and a disposable environment.
This spends tokens and runs generated JavaScript. The recorded runs used two
concurrent processes in opposite order. Preserve rows from both processes
even if a failed job causes a nonzero exit. Keep diagnostic stderr private.

```sh
bun wayfinder/test/replay.ts sol terra luna luna-xhigh > forward.jsonl &
first=$!
bun wayfinder/test/replay.ts luna-xhigh luna terra sol > reverse.jsonl
wait "$first"
cat forward.jsonl reverse.jsonl | bun wayfinder/test/replay-cost.ts
```

## Where the hypothesis came from

[Artificial Analysis](https://artificialanalysis.ai/models/comparisons/gpt-6-2-sol-vs-gpt-6-luna)
reported Luna at 12.8% on FrontierCode-AA 2.0 at medium and 18.4% at xhigh.
That made xhigh worth testing. The extra effort showed no observable
improvement on this small exercise. The task may be too easy to distinguish
the models. Try harder tickets with frozen inputs before changing defaults.

[OpenCode variants](https://opencode.ai/docs/models/#variants) name settings
for one model. [Oh My Pi presets](https://github.com/can1357/oh-my-pi/blob/main/docs/models.md#model-presets)
group role assignments and thinking defaults. Here the consumer can replace a
profile while the machine retains its job contracts. Benchmark evidence
informs which profile to choose. It never changes a running effort.

## Repeat the full workflow

Reprice the recorded data offline with the locked dependencies.

```sh
bun wayfinder/test/routing-cost.ts wayfinder/routing.jsonl
```

For a new live comparison, use a Codex login and run the following in a
trusted disposable environment. This consumes tokens and runs generated
JavaScript. Each command writes a row even for a failed verification and
returns a nonzero exit code if any attempt failed. Keep stderr private.
It can include error messages from the model or generated code.

```sh
bun wayfinder/test/compare.ts --routing keyed sol mixed luna-medium luna-xhigh > fresh.jsonl
bun wayfinder/test/routing-cost.ts fresh.jsonl
```

The profile implementation changed the executable after these measurements.
Compare new runs together. The report rejects different graphs, workloads,
verifiers or context policies in the same batch.
