# How much context does a coding agent need?

We gave every role in [Wayfinder](README.md) the same eight skills,
hoping the provider would cache them once and reuse them across the
workflow. We got our best cache hit rate, **70.6%**, and still spent
**2.8 times as many fresh input tokens** as the run that gave each role
only its own skills.

Across [17 attempts](measurements.jsonl), 12 changes passed independent
verification. Flow Machine recorded which version of each job ran and
what it consumed. That let us test three ideas about saving tokens.

## What counted as a delivery

We asked Sol 6.2 at medium reasoning to add cancellation and undo to a
four-file subscription library. The [runner](test/compare.ts) answered
the interview, approved a plan, checked that no branch had been created,
then authorized the build. It closed and reopened the effort between
commands.

An [independent verifier](test/benchmark.ts) checked the Git history and
ran each commit. It tested access before, at and after expiry, then
deliberately broke the code to see whether the generated tests caught the
faults. Our first attempt passed review and failed verification.

## Did pairing edits with checks save 63%?

Among successful runs, the `paired` profile used 27,733 fresh input tokens
against 75,743 for `reference`, a 63% saving. But two reference interviews
asked whether cancellation applied after expiry. Our script had no third
message. Another paired attempt went through a correction and stalled in
review over whether repeated cancellation must preserve object identity.

Each profile delivered once. Including the stopped attempts brought
fresh input per verified change to 76,033 for `paired` and 108,487 for
`reference`. **The observed saving fell to 30%.**

The [release](release.ts) showed why we couldn't credit pairing alone.
A **harness** bundles a role's instructions, skills, tools, context rules
and checks. The **composition** binds those harnesses to jobs in the
executable **graph**. The graph stayed fixed, as did the ticket slicing
and review harnesses. But three harness IDs changed. Besides asking
workers to submit each edit and check together, we supplied project
files up front and trimmed reference material.

## Where the cache hits came from

The initial shared-skills run reported zero cache reads. Inspecting the
requests showed that different tool definitions could appear before the
common text. We changed session routing and connection reuse, which
changed the graph. We compared both skill policies again on that build.

| Skills per role | Input served from cache | Fresh input |
| --- | ---: | ---: |
| Assigned skills | 37.9% | 17,210 |
| All eight | 70.6% | 47,690 |

Of 114,581 cached tokens in the all-skills run, 97,173 came on follow-up
calls within jobs. The remaining hits came when a role ran again. Every
role's first appearance was cold. The all-skills run also needed a
correction and another review. With one attempt apiece, we couldn't
separate the cost of that extra work from the effect of skill selection.

## Would it help to load skills on demand?

We clarified expiry and object identity in the scripted answer. That
changed the **workload** ID, which covers the starting files and both
messages. We kept these six attempts separate from earlier trials.

On graph `d048e91d`, only the interview and implementation harnesses
differed between preloading (`b6a8a485`) and on-demand loading
(`f66313f3`). All six changes passed. Loading on demand used **1.1%
fewer total tokens and 19.4% more fresh input** per verified change.

Each on-demand interview turn made two skill requests. Every worker
requested its testing skill. All 18 reads
succeeded. Interview calls doubled from six to twelve, accounting for
8,969 of the 9,512 additional fresh tokens.

## What we'd keep

For this task we'd preload each role's regular skills. Next we'd test
on-demand loading for references that only some jobs need. We'd keep
`reference` as the general default. One small repository and one model
give us little evidence about other projects. Token counts alone don't
establish a dollar saving.

For the next comparison, hold the graph, workload, model and verifier
fixed. Check which harness IDs changed, count the stops and follow the
expensive calls back to their jobs. When choosing a release, retain the
exact composition and compatible executable. [SQLite](adapters/sqlite.ts)
pins the resolved composition when an effort starts, so changing a
profile later leaves work in progress on its original settings.

## Reuse the evaluation

The study used release `0.46.0`. Today the [runner](test/compare.ts)
calls a [verifier](test/benchmark.ts) that checks the Git commits and
the cancellation behavior. The [evaluation library](../lib/runshape/README.md#evaluate-a-change)
knows how to count the work. Give it a trace and a verdict from a different
application and the same comparison works. New runs also record a digest
of the verifier and check arguments. Changing the test separates the results.

To recalculate all 17 attempts locally, run
`bun wayfinder/test/delivery-cost.ts`. It reads the saved measurements
without calling a model. [See the breakdown and repeat the comparison](tuning.md).
