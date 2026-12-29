# Operator experience audit of Pocock SDLC 0.57.0

**The operator can leave an approved build and resume it. They still
have to remember too much when they change a plan.** The most revealing
request was “Split the second ticket in two.”

This compares the [operator experience spec](operator-experience.md)
with release `0.57.0` of what is now [Wayfinder](README.md).
Code links open files in your checkout. The findings
and line numbers refer to the historical release.
The [source guidance](docs/README.md) explains the method. Our test here
is whether someone can use it without having to operate the agents.

## Two rehearsals that exposed gaps

These probes used scripted agent replies with the real state machine, SQLite and a
disposable Git project. Both probes exercised the public effort interface.

1. **Revise a saved plan.** Start a cancellation map. Save a cited finding
   about prepaid access and a decision to keep access through expiry.
   Approve the plan only. Close and reopen it. Both records are still
   present. Ask to split one ticket and route the revision to the spec
   writer. The replacement proposal loses the map. Only the first spec
   call received the citation. No build started.
   [Revision path](application/machine.ts#L43-L90) ·
   [Decision handoff](application/planning.ts#L109-L114)
2. **Reject an impossible breakdown.** Go straight from an ordinary
   interview to a spec. Have the slicer return a ticket that depends
   on itself. The machine correctly rejects the cycle, but the checkpoint
   still says “new” with zero messages and no spec. The person must repeat
   the request. A completed map already has a recovery point before the
   spec call. [Draft and slice](application/machine.ts#L83-L91) ·
   [Mapped recovery test](test/routing.test.ts#L61-L103)

## What the operator can rely on

One question cuts across these cases. Can the operator ask “Why?” without
changing anything? The client has [read-only status and review commands](adapters/acp.ts#L137-L146).
At a proposal, ordinary text goes back through intake. There is no separate
path for a question about the reasoning behind a proposal.

| Situation | Evidence in this release | Where the operator still has to step in |
| --- | --- | --- |
| Bring a request | [Intake](recipes.ts#L83-L95) can route a ready assignment directly or pause for a question, demo, map or spec. | Setup still requires a trusted check, credentials and provider registration. An inaccessible ticket needs its contents. The [interviewer](recipes.ts#L80-L95) asks one question at a time and lacks a way to stage [glossary or architecture decisions](adapters/pi.ts#L19-L27). |
| Decide with evidence | [Research](adapters/pi.test.ts#L274-L301) checks citations against sources read in that invocation. | If research stalls, a [human answer](application/planning.ts#L71-L104) can close the question without identifying the claim as a human assumption. |
| Try a design | [An isolated demo](test/decisions.test.ts#L26-L55) can return to the interview. Replacing a demo [invalidates verification](test/prototype.test.ts#L83-L107). | The operator launches UI demos. A worker receiving “keep B” lacks a [source pointer in the ticket](domain/contracts.ts#L8-L25). If setup stops after [selecting the question](application/planning.ts#L117-L124), a reply can bypass the demo because the [guard](application/planning.ts#L175-L183) checks for an existing artifact record. |
| Discover a dependency | The [map](domain/planning.ts#L37-L74) rejects cycles and tracks unresolved questions. | If deciding A reveals a prerequisite for B, the [next question](application/planning.ts#L106-L108) can still be B. The operator must catch this because follow-ups wait and saved edges cannot change. |
| Approve work | [Plan-only approval survives restart](test/lifecycle.test.ts#L84-L104). A changed revision needs fresh permission. | The [proposal](domain/delivery.ts#L29-L42) can reach approval without establishing how to test the behavior. A small change sends the worker [one summary](domain/delivery.ts#L24-L27) of the interview. |
| Return after interruption | [Recovery](test/crash.test.ts#L6-L64) preserves landed work. [Parallel workers](test/parallel.test.ts#L101-L151) can start newly unblocked tickets. | [Status](adapters/acp.ts#L70-L95) largely repeats the last message. A saved plan can display only its confirmation and build action. A blocked build can offer a retry without explaining what must change first. |
| Inspect delivery | [Two reviewers](application/machine.ts#L116-L146) assess the same checked commit. The host verifies the combined change. | The spec reviewer lacks [ticket-specific acceptance criteria](domain/contracts.ts#L14-L25). A passing check cannot establish test-first development. The [provider rehearsal](test/provider.test.ts#L105-L112) delivers with two edits and no worker check calls. |
| Ship and improve | The workflow stops at a reviewed local branch. | [PR preparation](docs/skills/engineering/pr/SKILL.md) and [retrospective](docs/skills/engineering/retro/SKILL.md) remain manual. Local approval grants neither publication nor changes to team conventions. |

## What to prove next

First, repeat both rehearsals. A ticket edit should preserve the accepted
decisions and their sources, show the changed breakdown and require a
fresh approval. A failed breakdown should resume from the last valid
spec. Then change a policy that affects another ticket. Only the affected
work should wait for a new decision.

The 103 offline SDLC tests passed. They exercise scripted routes and
real host behavior. They do not establish how often a live agent picks
the right route or how easily a new operator can use it. The
[first-time operator exercise](operator-experience.md#how-to-try-this-with-a-first-time-operator)
is still open.
