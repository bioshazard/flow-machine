# How much of a long conversation does the next agent need?

We used [Wayfinder](README.md) to plan a second engineering workflow
for T3, based on [Lauren Tan’s PStack](https://github.com/cursor/plugins/tree/515153c48278e228906827ef27ff4b20584603b8/pstack).
Planning took **7.28 million tokens** across 397 model calls. The largest
call during the decision interviews used **40,895**.

Then the spec writer ran out of budget twice. We changed the workflow
and started a fresh provider session in the same T3 thread. **The new
writer picked up all 29 answers without repeating the interview.**

## What survived the restart?

Suppose you’re comparing two designs. Halfway through, you ask how the
current system works. Who answers? How do you get back to the comparison?

The practitioner wanted one guide they could always talk to. They
called it the **PStack Sherpa**. It could bring in specialists while
keeping the conversation going. The recovered spec turned that decision
into a testable scenario. After the explanation, the guide returns to
both designs with the choice still open.

## How the interview stayed small

Pocock’s [Wayfinder instructions](docs/skills/engineering/wayfinder/SKILL.md#invocation)
already call for working one decision per session and sending research
to fresh agents. Flow Machine managed those boundaries behind one T3
conversation.

For each decision the interviewer got the question, its prerequisite
answers in full and an [index of related decisions](application/evidence.ts).
It could open a cited note on demand. The exploratory dialogue stayed
with the question that produced it.

| Planning role | Model calls | Largest call in tokens |
| --- | ---: | ---: |
| Initial interview | 4 | 13,293 |
| Mapping the decisions | 13 | 40,785 |
| Grilling | 59 | 40,895 |
| Research | 95 | 63,977 |
| Scouts checking specific facts | 226 | 86,237 |

The median grilling call used 18,763 tokens. The 31 scout assignments
accounted for more than half the planning tokens. Isolating the reads
kept the interview small. The scouts still did substantial work.

## Why the handoff failed

The planner tried to put writing the spec on the decision map.
[Wayfinder tasks](docs/skills/engineering/wayfinder/SKILL.md#ticket-types)
must unblock a decision, so the machine rejected the proposal. We helped
correct the map and the operator reviewed it. The interview settled what
the spec must cover. [`to-spec`](docs/skills/engineering/ask-matt/SKILL.md#on-ramps)
would write it.

The writer had a 272,000-token context window and a 600,000-token
budget for the whole job. Each new call counted earlier material again,
even when the provider served it from cache.

| Spec attempt on Astra 6.3 high | Decision lookups | Model calls | Largest call | Total tokens |
| --- | ---: | ---: | ---: | ---: |
| Original, exhausted | 17 | 9 | 127,407 | 682,637 |
| Retry, exhausted | 17 | 9 | 129,634 | 654,214 |
| Recovered, reached test review | 6 | 7 | 91,637 | 408,235 |

**The first attempt had 44,770 tokens left before its final call.**
That call used 127,407. It fit in the window. The workflow rejected the
result because the job exceeded its budget.

## What we changed

In 0.91.0 the [planner](application/planning.ts) gained one retry to
correct an invalid map. A second failure preserves the last saved answers.

In 0.91.1 we asked the writer to start from the agreement and look up
specific gaps. The [Pi adapter](adapters/pi.ts) ends collection at half
the token budget or 90% of the tool allowance and asks for a draft
that flags missing evidence. The hard limit stayed at 600,000.

With the operator’s agreement we used [`/fork-map`](application/fork-map.ts)
to copy revision 14 into the new release. We verified the **12 interview
decisions, 17 research answers and all 17 supporting notes** against the
backup. The original checkpoint stayed intact. No build permission
carried over.

Only the spec writer ran before test review. It proposed four ways to
test the design and flagged gaps, including which upstream instructions
still needed individual verification. The handoff worked. The design
still needed review.

## Why did the successful draft reuse less input?

The retry reused **86.6%** of its input and ran out of budget. The
recovered writer reused **80.5%** and reached review with **9,246 fewer
fresh input tokens**. Its first call had zero cache reads. All six
subsequent calls reused earlier input.

| Spec attempt | Fresh input | Cached input | Output | Share of input cached |
| --- | ---: | ---: | ---: | ---: |
| Original | 117,574 | 554,250 | 10,813 | 82.5% |
| Retry | 85,707 | 555,991 | 12,516 | 86.6% |
| Recovered | 76,461 | 316,175 | 15,599 | 80.5% |

We divide cached input by all input across the calls in each attempt.
Output counts toward the job budget but stays out of that ratio.

The [SDK](../lib/runshape/README.md) gives Pi a stable cache key for
the planning process. Codex can reuse a matching prompt prefix while
each decision keeps its own history. Cached tokens still occupy space
in the context window.

The recovered writer made fewer lookups and had fewer calls on which
to reuse earlier material. We changed the reading policy and started a
new provider session together, so we can’t isolate their effects.

## Reading the numbers

The [per-call measurements](pstack-usage.csv) cover 423 calls in two
T3 sessions through the first test proposal. Of **9,049,735 tokens**,
3,269,105 were fresh input, 5,584,773 were cached input and 195,857
were output. That puts the overall share of input served from cache
at **63.1%**. We counted cancelled work, both failed drafts and a
recovery discussion. We excluded separate rehearsals and later ticket
drafting.

Group rows by session, role and invocation to follow a job. `outcome`
applies to the job. `decision_reads` counts calls to `read_decision`.
“Largest call” uses the maximum `total` for each row, including fresh
input, cache reads and output. The newer trace also recorded context
usage and window size. Through the first test proposal its peak was
91,637 tokens, about 34% of the window.

We didn’t run the same brief with a practitioner managing Pocock’s
skills by hand. A fair comparison would first check whether both drafts
preserve the same decisions, evidence and open questions, then count all
the work it took to get there.

## After test review

The next two jobs fall outside the CSV above. Applying the
[evaluation package](../lib/runshape/README.md#evaluate-a-change) to the
saved trace showed why window size alone can't predict a budget stop.

| Job | Calls | Peak context | Fresh input | Cached input | Output | Total tokens |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Draft 40 tickets | 1 | 114,223 | 58,757 | 45,933 | 9,533 | 114,223 |
| Implement the first ticket | 11 | 67,042 | 487,154 | 115,712 | 6,611 | 609,477 |

The ticket writer finished in one call. The implementation worker
used at most 13.4% of its 500,000-token window. Only two of its 11
calls reported cache reads, covering 19.2% of all input. Even a
higher cache hit rate on those same requests would still have
exceeded the 600,000-token job budget before review.

### What changed after the stop?

We reconstructed the worker’s input and matched its digest to the
recorded invocation. It contained the full spec and 251 citations.
The new worker keeps the spec and an index of decisions. It can open
the citations and research notes for a decision when it needs them.
The same assignment went from 119,718 to 86,815 characters of serialized
input. This measures the initial assignment only, before the system
prompt, skills, tools and subsequent reads.

The [worker policy](release.ts) now requests process cache affinity
and trials a 1,500,000-token limit for fresh implementation work.
We rehearsed the [upgrade](docs/operator-guide.md#upgrade-a-session) on a copy of
the checkpoint. All 29 decisions, 17 research notes and 40 tickets
survived a reconnect. The rehearsal stopped at approval. It tells us
nothing about cache hits, total spend or whether the worker finishes.

### What happened on the next attempt?

The fresh worker made four model calls. It used 43,903 fresh input
tokens, 87,334 cached input tokens and 940 output tokens. Its largest
call used 44,153 tokens. Cache reads covered 66.5% of input. The worker
stopped at 132,177 total tokens because the release inventory named the
source files but the worker had no way to obtain them. The attempts
stopped at different points, so these numbers cannot tell us the cost
of completing the ticket.

We then [granted the ticket a pinned directory](docs/operator-guide.md#supply-a-ticket-with-an-upstream-release)
in an offline rehearsal. A scripted Pi worker read the plugin manifest
and copied all 643 files into a disposable checkout. The Git tree matched
the upstream subtree, including five executable files. No model needed
to read the full 6,598,249 bytes. This tested transfer only. A raw import
would still exceed the 240 KB review limit and include seven images.

### Which limits got in the way?

The two spec attempts and the first implementation attempt all stopped
on the same allowance. Each used fewer than 30 tools and less than five
minutes. None filled half its context window. A larger allowance would
have let all three take another step. The trace cannot tell us how many
steps remained.

The writer used to start drafting at half the hard token limit.
Doubling the limit would also double the research allowance and change
what we were testing. The [two budget profiles](docs/operator-guide.md#choose-a-budget)
now keep the drafting cue fixed. A useful comparison needs to include
quality of the finished work and the cost of discarded attempts.

We also rehearsed review on a disposable branch with the full upstream
tree and one adjacent text edit. Both review paths independently checked
the committed tree against the grant. The resulting diff took **436 bytes**
including the import summary and the edit. The fixture used a no-op check.
It measured the review input, without testing a working PStack provider.

### Did a worker finish the ticket?

On 0.95.0 the first ticket passed its intermediate check and landed on
the local integration branch. Its 643 vendored files matched the upstream
Git tree. Sol 6.2 at medium effort made 36 model calls and 64 tool calls.
The largest call used 90,052 tokens. Across all calls the worker used
89,696 fresh input tokens, 2,271,619 cached input tokens and 12,868 output
tokens. **96.2% of the input came from cache.** At 2,374,183 total tokens
the same calls would have exceeded the earlier 1,500,000-token allowance.

The worker also had the pinned source this time, so the larger budget
alone cannot explain the result. This measures one of 40 tickets.
The combined project check and review still lie ahead at this point.

### What did the token limit measure?

With 14 tickets integrated, the design worker stopped after 87 model
calls and 114 tool calls. Its largest call used 133,676 of 500,000
tokens. Across those calls it processed **10,095,827 tokens** and hit
the Generous profile’s 10 million limit. The machine discarded the
unfinished edits.

Of that traffic, 9,938,964 tokens came from cache. Fresh input accounted
for 133,211 and output for 23,652. There were no cache writes. The
[accounting regression](release.test.ts) applies both policies to the
same totals. We also replayed all 87 recorded usage reports in order.
The original policy stopped the worker on call 87. The policy in
0.102.0 charged **156,863 tokens** against the same allowance. That
would have allowed another step. We don't know whether the ticket would
have passed. The trace retains all the traffic for cost comparisons.

### How much work could run in parallel?

The first four tickets form a chain. After the fourth lands, model setup
and project understanding can start together. Later, workspaces unblocks
four tickets at once. Most of the time there are fewer choices.

We replayed the 40 approved tickets through the [frontier function](domain/delivery.ts).
Each round took ready tickets in plan order up to the worker limit, then
marked them all integrated. With two workers that took 29 rounds. Three
and four both took 26. **The longest chain alone contains 26 tickets.**
This assumes equal task lengths and free integration. Real workers finish
at different times and combining their changes takes work.

[Pocock’s ticketing skill](docs/skills/engineering/to-tickets/SKILL.md)
asks whether each blocker must finish before the ticket can start.
For example, the plan makes Autonomous Run wait for Shipping. Running
an experiment needs an isolated workspace, measurements and a way to
recover after interruption. Only Full Autopilot needs to merge the result.

In a copy of the graph we let Autonomous Run start after measurement
and workspace isolation. Stack mode waited for monitoring and Autonomous
Run. Full Autopilot waited for both stack mode and Shipping. All 40
tickets still led to final acceptance and the longest chain fell to 24.
Two other dependencies deserve the same check. Does discovering an
existing project skill require Swarm and Statechart, or do those tools
first matter when creating and maintaining skills? Does auditing a
transcript require capability versioning, or would the execution history
from delegation suffice?

We left the approved build intact. The replay can identify places to
question the plan. Only implementing the tickets independently can show
whether each one passes its checks without the proposed blocker.
