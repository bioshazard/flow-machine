# Flow Machine invariants

**An author can change how an agent works without changing what the
workflow can rely on.** The operator can change their mind without
learning how the agents coordinate.

These are the commitments behind the [vision](VISION.md). Each dates back
to a choice we made in the repository. The linked tests show what we
actually enforce. Run the offline checks from the repository root with
`bun run test:invariants`.

## What must survive a change

### 1. Every completed harness produces a validated, structured result

The agent may know the schema from the start or finish in prose and let a
separate call extract the result. Host code supplies facts it already
knows. An actor can combine several results into one completion event.
XState must be able to choose the next state without interpreting prose.
A valid result can say `blocked`. Failure, cancellation and exhaustion
carry no successful result.

**A structured result can carry a prose document.** The Wayfinder spec and
ticket bodies are Markdown. Keep rationale, examples and exceptions in the
author’s words. Give the machine fields for decisions it makes, such as a
ticket’s dependencies or a reviewer’s request for an answer. A transition
must never depend on finding a particular heading or phrase in a document.

For [UI prototypes](wayfinder/test/prototype-continuity.test.ts), the
worker writes source in an isolated checkout. The structured result names
the route, launch command and variants. The host checks the actual changes
and supplies the commit and artifact ID. A failed reply publishes no files.

The first two releases separated [answering from extraction](examples/hello-world/machine.ts)
and [extraction from routing](examples/bug-triage/machine.test.ts).
The [SDK tests](lib/runshape/sdk/session.test.ts) cover the boundary today.

### 2. Evidence belongs to the invocation that produced it

Two workers can both report success. If only one produced a patch or
passed a required check, only that one can claim the evidence. A tool
grant permits an attempt. A successful attempt still has to establish
the fact the workflow requires. Integration records where the work landed.
Verification records which commit passed which check. Only a passing full
check on the combined commit can release the change for review.

A [background finding](wayfinder/test/background-research.test.ts) can
arrive after a later command. Check the [inputs that justified the work](wayfinder/test/research.test.ts)
against the current map before accepting it. Save the finding without
overwriting the [active interview](wayfinder/test/research-recovery.test.ts).
The [supporting note](wayfinder/test/research-note.test.ts) must be
stored before the ticket resolves. The operator and agent can retrieve
the same note by ticket. The storage reference stays with the host.

**Keep evidence available without replaying it in the conversation.**
An [interview question](wayfinder/test/planning.test.ts) can depend on
many notes. The interviewer still receives the prerequisites. The operator
can inspect cited research or [check output](wayfinder/test/inspection.test.ts)
without starting work. Retry and repair depend on the execution result.
Changing the wording of a failure summary cannot change those decisions.

A required [spec correction](wayfinder/test/lifecycle.test.ts) quotes
an approved requirement, test interface, expected behavior or clarification.
An accepted test gap or the parent spec of a standalone ticket cannot
supply that authority alone. The reviewer judges relevance.

A blocking [standards finding](wayfinder/release.test.ts) names the
document containing the rule and quotes it exactly. The reviewer identifies
the affected change separately. Only rules supplied to that invocation or
read through its base-commit reader can support the finding.

From 0.7.0 through 0.49.0 we went from [checking a patch](examples/orchestrator/worker.ts)
to [reviewing evidence](examples/review/run.test.ts) and
[checking parallel changes together](wayfinder/test/parallel.test.ts).

### 3. A process keeps the release it started with

A release identifies the graph and the harness bound to each slot.
Changing a prompt, skill, tool grant, context policy, output contract or
gate changes the relevant identity. Moving a label affects future
processes. Resume the pinned release with a compatible host or stop.
Record the actual model and effort when the installation resolves a role
or the operator selects an override.

The [budget profile](wayfinder/release.test.ts) sets the limits on each
invocation and run, including how many tickets can run at once. Changing
the default cannot change an open effort. The first prompt pins the
operator's budget choice. A client replaying a preference on reconnect
cannot change the saved budget or the reasoning assigned to each job.

A free worker slot can take only a ticket whose blockers have landed.
Increasing the hard token limit must preserve the point where research
hands off its findings and the spec writer starts drafting.

**Pin what counts toward the limit.** The [SDK](lib/runshape/sdk/session.test.ts)
counts all reported tokens by default. A harness may exclude cache reads
when the host allows it and the provider’s breakdown matches the total.
Keep total traffic in the trace either way. Cache hits still occupy context
and can cost money. They never buy extra tool calls or time.

When a host serves multiple releases, select the executable before
opening the effort. Only a new session may select the current default.
The [session router](lib/session-router.ts) accepts host-installed
backends. A saved pin identifies code without granting permission to
load an arbitrary path. The [upgrade test](scripts/wayfinder-provider.test.ts)
checks both ACP versions against the same saved effort.

Stable and Dev select defaults independently. Installing local changes
moves Dev only. Both can reopen the same pinned executable. A
[direct plan copied for recovery](wayfinder/test/fork-plan.test.ts)
belongs to a new effort, requires the original base and carries no authority.
If verification stopped after the change landed, check the commit chain
and bind the new proposal to that change. Record approval before creating
the destination branch.

An [open interview](wayfinder/test/fork-interview.test.ts) can move to a
fresh session at the same question. Preserve the public conversation,
notes and findings. Leave private model history in the pinned session.

For a [blocked build with a decision map](wayfinder/test/fork-wayfinder.test.ts),
check the source tracker, research objects, base and delivery branch.
Validate [ticket dependencies](wayfinder/test/fork-partial.test.ts)
at each worker's starting commit and [verify the Git history](wayfinder/test/verify-recovery.test.ts).
Bind the new proposal to the imported commits and clarifications.
Only a fresh approval can create the destination branch and run the
remaining tickets. Keep the original session and branch intact.

Process pins arrived in 0.9.0, independent [harness versions](lib/runshape/sqlite/registry.test.ts)
in 0.20.0 and [model profiles](wayfinder/release.test.ts) in 0.53–0.54.

### 4. Context and authority travel separately

Choose the history and evidence each job needs. A fork can inherit a
conversation. The host grants the child its own tools, workspace, scope
and limits. A prompt, skill or tool argument cannot grant permission.
Keep private intermediate work out of the operator's conversation.

Research can identify an upstream release. Only the host can grant a
ticket its bytes. Pin the artifact identity in the implementation
binding, show it at approval and give only the assigned worker its
[read and copy tools](wayfinder/test/artifact-tools.test.ts).
The worker chooses a new destination in its checkout. The host selects
the source and [rejects changes on reopen](wayfinder/test/artifact-grants.test.ts).
Only a new directory verified against an approved pin in the committed
tree may be summarized for [review](wayfinder/adapters/git.test.ts).
Verify paths, bytes and executable modes. A worker's copy report cannot
stand in for this check.

When a skill asks for a tool or another agent, identify who can make
that call. Exercise the handoff from the requesting harness through
the actual grants and back to its caller. For example, seeing two
reviews after a build cannot tell us whether an implementer can
[request both reviews and receive the findings](wayfinder/test/acp-v2.test.ts).
Record any intentional limits with the skill binding.

**Personal skills belong to the operator.** A leading `$name` in the
[main conversation](wayfinder/adapters/acp.test.ts) can start one
[isolated request](wayfinder/adapters/personal.test.ts). Keep the selection,
tools and response out of workflow prompts, workers and approval decisions.
A [preview change](wayfinder/adapters/manual-preview.test.ts) needs its own
confirmation even when the client automatically permits commands.

A [decision lookup](wayfinder/test/evidence.test.ts) reads the settled
question and answer from the snapshot supplied to the job. The host
includes exclusions and assumptions directly. A summary can omit a
detail, so the worker must have a way to retrieve the decision without
inheriting the interview or access to a mutable tracker.
A [dependent researcher](wayfinder/test/research-note.test.ts) can read
the notes of its direct prerequisites. The host resolves storage references.
The researcher must still read primary evidence for each new citation.

A [replan](wayfinder/test/planning.test.ts) and a [decision interview](wayfinder/test/grill-lookup.test.ts)
can open related tickets by ID. The index and its reader must describe
the same map revision. A lookup returns the saved record and leaves
the earlier private conversation behind. A [project scout](wayfinder/release.test.ts)
gets a standalone question and read-only file tools. The caller keeps
its own transcript and ticket permissions.

[External scouts](wayfinder/test/context-access.test.ts) can investigate
a factual question before the project has a repository. A scout receives
one authorized source. A search hit alone cannot establish a finding.
When a scout answers only part of the question, keep the finding and
its open questions together. Both complete and partial external findings
require a successful primary read. Save the references actually read with
the accepted turn so the person can inspect them after reconnecting,
including during mapping, grilling, discussion and demo questions. A blocked
report supplies no evidence. Changing the source catalog requires a new effort.

A [public web request](lib/context/web.test.ts) must release its caller
at the deadline or on cancellation, even if DNS or HTTPS never responds.
An expired request cannot supply evidence or block the rest of the interview.

[T3 project readers](lib/context/t3.test.ts) use the current session's issue
and pull request connectors. The scout supplies no project or repository.
The [host configuration](lib/t3-session.test.ts) must match the bridge
offered by the [ACP session](lib/acp/stdio.test.ts). Never execute a
client-supplied command or reuse the process's initial credential across
conversations.

The [operator's conversation](wayfinder/release.test.ts) can also receive
discovery and invocation grants for [live host tools](lib/t3-tools.test.ts).
The composition pins those grants. The session determines which tools
exist. Check the advertised name and ask the host to authorize the exact
arguments before dispatch. Never automatically retry a write with an
unknown outcome. Keep these grants out of scouts and background work.

For [authenticated GitLab lookups](lib/context/gitlab.test.ts), the host
constructs a read-only command and asks the [ACP client](lib/acp/permission.test.ts)
to authorize that invocation. A previous approval, a client name or a
description of the runtime mode cannot authorize the next command. Denial,
cancellation or loss of the session leaves the command unexecuted.

The same permission boundary applies to [operator Bash](wayfinder/adapters/bash.test.ts).
The host chooses the starting directory and submits the exact command,
including that directory, to the client. The
[active UI checkout](wayfinder/test/operator-bash.test.ts) must still
match its saved artifact. A missing checkout cannot redirect a command
into the product. A background command belongs to the provider session
that launched it. A job handle never selects an arbitrary system process.

[Planning continuity](wayfinder/test/continuity.test.ts) carries accepted
Pi messages from interview to spec to tickets. Each step replaces its
instructions and executable tools. The [checkpoint](wayfinder/test/checkpoint.test.ts)
saves history and workflow state together. A trace flush or a rejected
result cannot advance the conversation. If an explanation leads to a
revision, keep the accepted history and add the resolved change. Leave
speculative alternatives behind.
Showing the [current test proposal](wayfinder/test/decisions.test.ts)
again must preserve its wording and revision without another survey or spec run.

Research can [end collection early](lib/pi.test.ts) and use one final
tool-free turn to submit a cited handoff. It stays separate from the
decision. On [resume](wayfinder/test/research-handoff.test.ts) the host
keeps the verified sections and gives a fresh worker a short summary of
what remains. Each section must cite evidence read in its own invocation.
Hard exhaustion yields no result and preserves the last valid checkpoint.
Changing the question, scope or prerequisites retires stale progress.
The spec writer may [retrieve a cited note](wayfinder/test/research-note.test.ts)
only through a settled decision in the current effort.

During [mapping](wayfinder/test/map-continuity.test.ts), the survey
and each decision have separate conversations. Keep a scout’s findings
through follow-up questions about that decision. Switching decisions or
replacing the demo ends that conversation. Leaving an unsaved map restores
the interview with the person’s corrections.

A [prototype](wayfinder/test/prototype-continuity.test.ts) suspends
the interview. Its worker gets a brief. When the person decides, their
words and the accepted evidence return to the interview. The exploratory
discussion expires. Only current decisions grant access to their artifacts,
even if the conversation mentions a retired one.
An [approved small change](wayfinder/test/small-continuity.test.ts)
can continue that conversation until its first checked candidate. Ticket
workers, reviewers and corrections start fresh.

Compare [child isolation](lib/subagents/adapters/pi.test.ts) in 0.5–0.6
with the [capability](lib/runshape/core/capabilities.test.ts) and
[context](lib/runshape/core/context.test.ts) policies introduced in 0.18–0.19.

### 5. Workflows own decisions and adapters translate them

Keep domain rules independent of clients, providers and storage.
Application code defines the ports it needs. The composition root binds
the adapters. A different client can present a decision differently
without acquiring a different power to authorize work.

The [import checks](scripts/check-imports.test.ts) enforce dependency
direction and acyclic production packages. The [session port](lib/agent-session.ts)
lets independent ACP and Pi RPC adapters work together. These choices
grew out of 0.8.0, 0.12.0 and 0.33.0.

Show work as it happens. The [activity projection](lib/flow-activity.ts)
uses harness and tool lifetimes from the SDK. The application reports
operations outside a harness at the point of execution. A completed
ticket save means the transaction committed. A human decision is a
separate event.

**A tool call should be equally inspectable wherever it runs.** The tool
adapter selects a safe title, input fields and a short result. A parent,
scout and implementation worker reading the same file should all show its
relative path and how much was read. The [shared projector](lib/flow-activity.test.ts)
keeps those details with the call that produced them, even when other
workers finish first. A new tool can supply its own display data without
registering a second label in the client.

Keep raw arguments, file bodies, search terms, arbitrary commands and
logs out of the activity feed. Omit details that cannot be safely shown.
Keep display fields out of the durable trace and model conversation.
A client may retain the activity it receives.
The [transport tests](lib/acp/activity.test.ts) and [workflow test](wayfinder/test/acp-v2.test.ts)
check that concurrent calls stay with their worker through cancellation
and resume.

Keep the operator’s decision visible as background work settles. In
Wayfinder, one research batch owns its lookups and progress count.
An [automatic save](wayfinder/test/tickets.test.ts) still commits the
ticket and checkpoint together without announcing another map approval.

**A conversation can end while work continues.** The graph pins the
[execution lifetime](lib/runshape/sdk/execution.ts) of a step. The
foreground caller can cancel it until the workflow accepts responsibility.
After that handoff, a progress question or a cancelled reply leaves the
same workers running. Background work still owns its dependencies,
limits and cleanup. It gets no extra permissions.

For [Wayfinder delivery](wayfinder/test/background-build.test.ts), the
approved build keeps the sole checkpoint writer. Inspecting it cannot
dispatch work or rewrite the plan. A [pause](wayfinder/test/pause.test.ts)
preserves completed candidates and outstanding questions. Stopping the
build or closing its session drains its workers. A saved checkpoint alone
never proves a worker is alive or grants permission to restart it.

Context occupancy belongs to one session. Show its last measured model
call, including cached input. A smaller projection can lower the reading.
Keep a worker’s reading off the parent’s meter. Missing measurements
produce no update. Only token spend accumulates across calls.

### 6. Approval names an action and the exact work it covers

**Waiting for a person to review a draft costs no agent time.** Wayfinder
checkpoints a [map draft](wayfinder/application/planning.ts) and ends the
run before showing it. Saving starts a [fresh run](wayfinder/test/acp-v2.test.ts)
bound to the draft the person saw. A later edit needs its own approval.
The linked Markdown is a copy for reading. Only the checkpoint supplies
the proposed change.

In Wayfinder, a question about a demo leaves its decision open.
Agreeing to tests lets the machine draft tickets. Saving the resulting
plan and authorizing a local build are separate acts. A ready ticket or
small change includes the tests in its one approval.
Show the scope, revision, starting commit,
branch, worktree preparation and checks before approval and after reconnect.
A [form](wayfinder/adapters/acp.test.ts) binds a choice to the displayed
revision. Opening or dismissing the form grants no permission. Asking for an
explanation preserves the revision. A changed plan or base requires a new
decision. Local approval grants no publication rights.

[Preparation](wayfinder/test/project-preparation.test.ts) belongs to
the local project operator. Changing its arguments invalidates approval.
Each [isolated checkout](wayfinder/adapters/git.test.ts) starts clean,
runs the configured preparation independently and rejects changes to
HEAD, tracked files or nonignored untracked files before proceeding.
The worker and intermediate commits may use a focused project check.
Final review requires the full check on the combined commit. Both commands
belong to the approval and the saved effort.
When [automated review cannot proceed](wayfinder/test/inspection.test.ts),
keep the check result across restarts. A passing check alone cannot establish
delivery. An unchanged input limit cannot be cleared by resuming verification.

For a [wide refactor](wayfinder/test/deferred.test.ts), an approved
plan can defer intermediate checks on named batches. Finish ordinary
tickets first. The batches can then land on the integration branch and
unblock one another. A single final ticket requires the full check on
the combined head. A restart must preserve that obligation. Report
deferred commits separately from individually checked commits, even
after the combined check passes.

An [implementer requesting review](wayfinder/test/worker-review.test.ts)
can invoke the two pinned reviewers on a checked snapshot. The host owns
the original assessments. Reuse requires the same commit and approval
in the same turn. Any other result needs its own review before delivery.

A [merge worker](wayfinder/test/merger.test.ts) can edit an isolated
combination. Only the host can advance the integration branch. A failed
full check can commission [one repair](wayfinder/test/check-repair.test.ts)
on the failing commit. Infrastructure failures grant no such authority.
The check adapter classifies interruptions. The workflow can
[recheck the same commit](wayfinder/test/inspection.test.ts) without
commissioning an edit. If a repair stops before producing a candidate,
resume establishes whether the failure still exists before assigning work.
After a correction, [focused verification](wayfinder/application/review.ts)
keeps the commit behind each assessment. A changed requirement invalidates
the old Spec assessment even if the commit is unchanged.

[Readable names](wayfinder/test/aliases.test.ts) stay unique within a
project across reconnects. Resolve the name to the exact identifier before
checking the current effort, phase and revision. A name grants no authority.

[Starting in a fresh folder](wayfinder/test/fresh-project.test.ts) leaves
it untouched until the person approves Git setup. That permission covers
one empty initial commit in the named folder. Existing files require the
owner to prepare the first commit. Build approval stays separate.

[Project documents](wayfinder/test/documents.test.ts) belong to the
reviewed revision. Drafting a definition or saving a plan grants no
permission to write project files. An [assignment](wayfinder/test/tickets.test.ts)
read from the tracker must match what the person approved before dispatch.

[Saving progress on a question](wayfinder/test/decisions.test.ts)
keeps it open. A checklist can describe how to get an answer. Only a
reviewed resolution can release work that depends on that answer.

Each decision has one owner. Product behavior belongs in the spec, the
breakdown belongs in tickets, and permission belongs to the workflow.
“Plan only for now” governs what can run today. “Split it into two”
governs the current breakdown. Neither becomes a product requirement.
A [delivery question](wayfinder/test/worker-question.test.ts) pauses work.
Only an approved clarification travels to the next worker or reviewer.
[Discussion](wayfinder/test/dialogue.test.ts) can explain a choice,
show a saved answer or propose a replacement. Speech alone never
approves the change, resumes delivery or runs another correction.

The [approval tests](wayfinder/test/lifecycle.test.ts) and
[reconnect rehearsal](wayfinder/test/decisions.test.ts) cover the
distinction developed in 0.44.0, 0.51.0 and 0.58.0. An
[interrupted question](wayfinder/test/routing.test.ts) suspends approval
until the interview establishes whether the person requested a change.

### 7. Recovery starts from observed work

Reopening a session should let the operator inspect progress without
starting jobs. On resume, reconcile the checkpoint with the actual
effects. Preserve verified work. If a write may have happened, establish
its outcome before repeating it.

In 0.7.0 the orchestrator could recover an interrupted patch. In 0.9.0
it began [blocking for inspection](examples/orchestrator/machine.test.ts)
when the worker's decision was lost. In 0.49.0
[Pocock SDLC](wayfinder/test/crash.test.ts), now Wayfinder, could discard an unfinished
isolated checkout and retry that ticket. Neither treats a crash as success.

### 8. A comparison needs a known method and a verified outcome

Follow a result back to its invocation, harness and pinned composition.
Trace digests identify supplied data without retaining a full transcript.
Compare like inputs under the same verifier. Count failures and retries,
separate fresh input from cache reads and keep missing usage unknown.
Report peak context, fresh input, cached input and output together.
Add token spend across calls. Take the largest measured context across
those calls, leaving the peak unknown if any reading is missing.

See [interrupted trace recovery](lib/runshape/sdk/recovery.test.ts)
from 0.22.0 and the [evaluation tests](lib/runshape/eval/index.test.ts)
behind the 0.45–0.46 [case study](wayfinder/case-study.md).

## Where the implementation still falls short

- **Evidence.** A reviewer can misname the command that ran. A passing
  check and an empty findings list also leave open which criteria were
  exercised. Let the host report execution facts and the reviewer explain
  what remains unproven.
- **Versioning.** Wayfinder shares a [gate fingerprint](wayfinder/release.ts)
  across slots. A local gate change can change every harness ID. Ideally
  only harnesses using the changed behavior acquire new identities.

When changing a boundary, name the promise at risk and add the smallest
test that would catch its loss. If the promise itself changes, update
this document and the affected [operator experience spec](wayfinder/operator-experience.md)
with the reason.
