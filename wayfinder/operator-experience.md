# Wayfinder operator experience spec

> I want customers to be able to cancel their subscriptions themselves.
> For now, just give me a plan.

**A practitioner who knows the product should be able to take this request
to a reviewed local change without learning how to run a team of agents.**

This spec describes how the [Wayfinder vision](VISION.md) should work
in practice. The [0.57.0 audit](operator-audit-0.57.0.md) records which
parts work today. The [author’s guide](../VISION.md#the-operator-experience-spec)
explains how to write a spec like this for another method.

## What the person brings

The operator knows what customers need, which tradeoffs they can accept
and who can authorize a change. They can say “I don’t know yet.” They can
ask to see an example, question the advice or stop with a saved plan.

Someone has to connect the project, choose a trusted check, supply model
access and set permissions for source material and execution. In a team,
a maintainer can do that once. A solo developer wears both hats. Show them
what the setup allows before it matters.

The author supplies defaults for skills, models, effort, context and
delegation. The operator can inspect or change the available choices.
Knowing which model to assign a researcher is never a prerequisite for
asking a product question.

The person can ask “Why are we doing this?” at any point. A useful answer
names the decision the work will inform, what evidence is missing and
what would happen if they stopped here. A question should leave the current
draft, saved answer and permission to proceed unchanged. This applies while
reviewing a map, during a build pause and after the review report arrives.

### Use a personal skill without answering the question

The interviewer asks when access should expire. The operator types
`$show-me compare both timelines` in the same thread. They see the
comparison and can still answer the question. A pending draft keeps the
same approval rules. If they ask to share a prototype, they see the
proposed name and port before anything is exposed.

Only the operator can start a [personal skill](docs/operator-guide.md#personal-skills).
The machine's workers never receive its instructions, tools or replies.

## What happens in the conversation

These are situations a person can encounter. A small, well-defined change
can go straight to approval. The person never has to pick a workflow.

**Show the decision once, where the person can act on it.** A proposed
map or answer belongs in the conversation. Summarize what would change
and what saving will start. Link the full draft and offer `/map full` for
people who want to read it in the thread.

I can leave overnight, reopen the conversation and reply `save`. Time
spent reading never counts against the run. Saving applies to the draft
I saw. If it changed, show me how to review the replacement. Asking a
question or opening the draft leaves it pending.

When a later step uses a form, put the proposal and its effects there.
Use the next message for the outcome or the next question. A text-only
client needs the same information alongside the commands to act on it.

### “I just opened an empty folder.”

Start the interview immediately. When a proposal, spec or prototype first
needs a Git commit, show the folder and ask before creating an empty first
commit. The person can defer, reconnect and continue without repeating the
interview. If files already exist, leave the first commit to their owner.
Setting up Git grants no permission to build.

### “Just give me a plan.”

The interviewer can send a fresh scout to check how cancellation works
today. The person gets the relevant finding and can ask where it came
from. They can stay focused on the first consequential choice.

Independent checks of different sources can run together. Show each
scout's source and progress separately. A slow website should leave
the project scout free to finish. Give each public web request ten
seconds, including DNS. If it times out, let the scout continue with
other evidence or report the gap. If an authenticated lookup needs
approval, show the command before it runs.
If the host declines, explain what remains unknown. An empty folder
and a private project the scout could not access are different findings.

**What did it check?** Opening a scout should distinguish one file read
from the next. Show the same safe details for a tool in the main
conversation, a nested worker or a review. A listing can show a few
file names. A read can show the path and how much came back. A host
lookup can name the tools it found. Keep private searches, message
contents and file bodies out of activity.

### “Can you file that follow-up?”

Use the tracker selected by the current project. When the person asks
which actions are possible, check the live host catalog. A request to
look up an issue grants no permission to change it. For a requested
change, send the exact action and arguments to the host for its permission
decision. Report the resulting link when available. If the outcome is
uncertain, check what happened before trying again.

Filing a follow-up leaves the local plan and build approval untouched.
The person can request this during the interview, while settling a
decision or when discussing the result. A research document or a tool
response cannot make that request on their behalf.

### “What did you find?”

Suppose a scout finds the cancellation policy but cannot open the
linked support rota. Show that the check answered part of the question.
Use the policy in the interview and keep “Who handles exceptions?” open.
When the person returns, `/sources` should still show the policy, its
reference and the unanswered question without repeating the lookup.
This applies even if the lookup happened while discussing a demo,
drawing the map or settling one of its questions.

The person should be able to tell whether the machine is working,
waiting for them or finished. Show “Draft the specification and tests”
while the spec is being written. Close that activity before asking for
agreement. After agreement, show the spec being saved and the work
being split into tickets. A person returning to the conversation can
see which operation finished without interpreting a model transcript.

> Customers currently keep access until their paid month ends. I’d keep
> that rule when they cancel themselves. Does that match your intent?

The operator can inspect the source of the first sentence and disagree
with the recommendation. The machine remembers the request to stop at
a plan. Answering “yes” settles the product question. It grants no build
permission.

If the person corrects the proposed behavior and returns tomorrow, the
spec and tickets should reflect the correction. They should also retain
the reason behind it, including a scout’s finding that the person never
had to repeat. A failed attempt at drafting the spec should leave the
last accepted conversation available for a retry.

Asking “Why that test?” and then saying “Use the other one” should
preserve the earlier findings and carry the chosen test into the spec.
The person should never have to repeat the evidence to make an edit.

After an install, reopening the conversation continues the same work
with the release it started on. A fresh provider session can use the
new release in the same thread. If the person explicitly moves an
interview before the first map draft, repeat the exact open question.
Keep their answers, agreed terms and source findings available.
If the required release is unavailable, explain what needs restoring
and leave the saved work untouched. The operator should never have to
guess which version to pick to continue a conversation.

If two choices are independent, offer them together with a recommendation
for each. Wait for the access decision before asking how long customers
should have to undo cancellation. When a term like “canceled” turns out
to mean different things to billing and support, propose a definition the
team can keep with the project.

> Let’s use **Cancellation** for stopping the next renewal. The customer
> still has access until the end of the paid period.

Carry that definition into the spec and tickets. Show the exact wording
before building. If a hard-to-reverse trade-off needs an explanation for
future maintainers, offer to record the decision and why. Someone who
stops at a plan can read both in `/docs` without changing a project file.
If Billing and Support both propose “Cancellation”, withdrawing Billing’s
definition must leave Support’s intact. Clarify an ambiguous request first.

The person can look up saved work with `/tickets`. An unanswered question
and a piece of implementation work have distinct identities, even when
their titles match. A draft edit leaves the saved ticket intact.

If the person brings an actionable ticket instead, show the assignment
and its source. A reference from `/tickets` should let a fresh conversation
in this project retrieve the independent ticket and its parent spec. Show
the title, what this ticket alone delivers, and what will be tested.
Require a new decision to build. Explain stale references before starting
work. The source plan stays untouched.

### “I need to try that.”

The agent can propose a small experiment. The person can also ask for
one midway through an interview, even if the saved map has no prototype
planned. Keep the question open while they try it.

A question about timing gets a runnable example. A question about layout
gets alternatives in the app.
The person sees what the experiment can settle and what they have to run.
They can also ask the main conversation to start the demo and give them
a link. Check the actual launch command and reachability before claiming
it works. Keep the server local unless the person asks to share it.
They can ask to stop it later. Starting a server leaves the question
open and the UI verification step intact.

They can decline, try it, combine ideas or return to the question.
“What does this button do?” keeps the example open. Asking to try a
different scenario replaces the example without settling the decision.
If the person later replaces an agreed choice, show only the current
choice in the proposal. Keep unrelated decisions intact.

Suppose the person says “Keep B’s undo button, but use A’s wording.”
Show the behavior that will carry forward and link to the exact example.
A worker should be able to check what B meant days later. The machine
keeps the experiment separate from the product and asks again if the
example changes. If generation fails, keep the brief for a retry and leave
the unfinished files out of the next attempt. A failed launch leaves the
question open. “Let's decide
without a demo” returns to that same question, even on a saved map.
Trying another scenario for that question starts a fresh demo. Check its
navigation again before reporting that the controls work.

### “We need to check the billing terms first.”

Keep the unanswered question in view. If the team needs to check terms
in seventeen regions, show one research activity. Let the person open it
to see progress, inspect individual lookups and find the regions where
the evidence is incomplete. Saving each finding should take no space in
the interview.

The agent distinguishes a fact it can investigate from a policy the
person needs to choose. While the agent reads the terms, let the person
answer an independent question or try a prototype. When a finding arrives,
keep the current conversation intact. Mention the fact that changes the
recommendation. Offer a way to open the cited research. Keep the short
answer on the ticket and the source list in the note. A person
returning tomorrow and an agent starting fresh should be able to open the
same cited note without repeating the investigation. A changed question
or changed prerequisites invalidate the old lookup.
If the terms are unavailable, say what is missing. A person can supply
a source or choose to proceed on an explicit assumption. If the team can
still try the cancellation screen, show it now. Keep the missing terms
visible on the map and return to them when they hold up further work.
Opening the map or settling an unrelated question should never send a
researcher back to the same missing source.
When the person pauses an interview, reconnecting or using `/resume`
shows where they stopped without starting another investigation.

If an investigation is too large for one run, show which question paused,
what the researcher established and where the next one can pick up.
Keep dependent choices closed. Let the person inspect the cited progress,
continue or narrow the brief. If a hard stop prevented a handoff, say
whether a retry will use earlier progress or start over.

When several decisions depend on each other, show what is settled, what
is ready, what is waiting and why. Suppose the team learns that app-store
subscriptions follow different rules. Before continuing, the agent proposes
which questions that changes. The machine holds affected work, preserves
unrelated answers and shows what needs another decision. The person
can narrow the scope to web subscriptions.

Agreeing on what the spec must cover settles that question. If earlier
uncertainties remain on the map after the last answer, check them against
the saved decisions. Show which ones the answers cover and let the person
review their removal. Keep genuine uncertainties open.

If the planner proposes an invalid change, give it one chance to
correct the draft. If it still fails, explain what went wrong and how
to resume. Preserve the person's last answer and the saved map.

Once the map is clear, draft the spec from the saved decisions. Look up
specific gaps in the research notes. Reserve enough of the reading budget
to write the draft and flag evidence still missing. The person should
never have to write the spec to finish the interview. They still get to
review the draft and its proposed tests.

Before the person saves an exclusion, explain that the question will stay
closed for this effort. Changing the web cancellation policy later must
leave the excluded app-store question closed. If the team wants to take
on app-store subscriptions, start a new effort.

### “Save my agenda and stop until the meeting.”

Suppose the person needs to decide whether to try an after-school bus
service. The interviewer proposes a goal for the planning effort. The
person can narrow it to one school before the planner charts any work.
The planner asks about the open decisions across that scope.

One question is who will lead the trial. “I’ll offer to lead if everyone
agrees” is useful progress. Save the agenda with the open question.
When the person comes back, they can see what to ask and what still
depends on the group’s answer. Reading the map or resuming the session
must leave that work alone.

While a question is open, keep the evidence gathered for it across
replies and restarts. Carry the agreed answer into dependent work.
Leave the exploratory conversation with its question.

If a later question needs a detail from another decision, the agent
can look it up. For example, a cancellation receipt might need the
exact time access ends. The person should not have to repeat that
decision or find its ticket number.

After the meeting, “Jo accepted” can become a proposed answer. Show what
saving it will settle. Only after the person saves that answer can work
that needs a confirmed lead begin.

### “Why does undo have to wait for cancellation?”

The agent explains that undo needs a scheduled cancellation to reverse.
The person can ask follow-up questions about a proposal or a saved plan.
The same revision remains available. No new approval prompt appears.

“Could you split the undo ticket?” sounds like a question too. It asks for
a change. Show the new breakdown for review and retire the old revision.

### “Will that test prove the customer can find the button?”

Show where each check runs, what it catches and what it misses. The
cancellation API can prove that renewal stops. The person can ask for
a check through the settings page too. On a larger job, agree on the
tests before drafting tickets. A conversational “go ahead” can bring
the current test proposal back for confirmation. Show the same wording
without reopening the map or drafting the spec again. This cannot
authorize a build. Make the resulting spec available with
`/spec` even if drafting stops there. If the proposal changes, show the new
one for agreement. On a small change or a ready ticket, include the
tests in the existing approval. Either way, building requires an
explicit choice to build.

### “Split the work into smaller tickets.”

Show the agreed behavior, exclusions and tests alongside a numbered
breakdown. What will each ticket deliver? Which others must finish
first? Ask whether the sizes feel right, whether anything should be
split or merged and whether every dependency is needed.

Start with a short overview. Keep the complete
[spec](docs/skills/engineering/to-spec/SKILL.md) and
[ticket review](docs/skills/engineering/to-tickets/SKILL.md) available
in the conversation with `/proposal full`. The confirmation form names
the revision and shows the order of work. A person can read one ticket’s
full acceptance criteria without starting a job, changing the proposal
or granting permission. Approval covers the whole revision.

Give the revision one short name everywhere, including the form and the
command a person can copy. After saving a plan, show the ticket order and
blockers on return. Keep the full proposal and exact identifiers available
on request. A change to the plan gets a new name.

Splitting a ticket changes the breakdown. It preserves the web-only scope,
the billing evidence and the chosen design. Show the difference. If the
person changes a policy, identify affected work and ask about those
consequences. Starting over is an explicit choice.

“Plan only for now” is a stopping point. Tell the person how to inspect
the saved plan and how to authorize a local build of the whole revision.
A later build can proceed without rewriting the product spec. Asking for
one review instead of two changes the tickets. The spec still describes
what the customer can do.

### “How’s it going?”

After I approve a build in ACP v2, I can keep talking. Tell me how many
tickets have landed, who is working on what and whether you need a
decision. I can interrupt that reply and the same workers keep going.
Keep each worker's tools and clean worktree check with its ticket. Show
integration and the combined check under the build. Bring the outcome
or a question back to the main conversation.

I can see a newly unblocked ticket start without sending another message.
If workers share a timeline, I can tell which ticket edited a file even
when two workers touch it. Show the ticket ID beside each action and
keep the full assignment on the worker.

If I ask “Why is that ticket waiting?”, explain the dependency or
capacity limit when the current facts support it. Say when you can’t
tell. I can ask a follow-up without opening a worker. The answer can’t
change the plan or direct a worker. If a worker needs my decision while
you’re answering, show me the decision instead. Keep `/status` instant
and independent of the model.

If I pause, finish current work and keep checked candidates. If I stop
the build, interrupt the workers and show me where I can resume.
Reopening the thread must never silently restart them.

Opening an implementation worker should answer “Which file?” and “Which
check?” without asking the model. Show the relative target or artifact
when safe, distinguish focused tests from intermediate and full checks,
and attach available test counts or a short failure diagnostic to that
same call. A worker's passing test only describes its own checkout.

Saving the plan leaves the project unbuilt. When the person returns, they
can inspect the agreement, its sources and the outstanding choices without
starting work or reconstructing yesterday’s conversation.

### “The rename breaks the build until all callers change.”

For a wide refactor, show which edits can land without passing individual
checks. Explain that exception in the proposal and again when the person
chooses whether to build. Run ordinary checked tickets first. Keep the
deferred batches and their final verification ticket together in this plan.

Show each batch as prepared or landed with checks deferred, including
after reconnecting. The final ticket waits for all batches. The host runs
the full project check on the combined commit without assigning another
edit. Review waits for a pass. Keep the verification ticket open until
delivery and show the commit that passed.

### “Build the plan I reviewed.”

Show the exact scope, where changes will land, how each worktree is
prepared and which checks run during implementation and before review.
The person can choose to build from the displayed proposal, including
a recovered proposal. They never need to retype its name when the client
offers buttons. Saying “go ahead” reopens the choice, as does
`/implement`. Dismissing it leaves the
proposal available. An old approval cannot authorize a changed plan,
starting commit, command or artifact grant.

With **Workflow models** selected, offer Standard and Generous in the
client's effort picker before the first message. The choice sets the
workflow budget. Keep each job's reasoning level intact. Probing the
picker creates no saved effort. The first message pins the budget, even
when it is a command. Reopening a thread restores the saved choice.

Show the pinned budget and the worker's token, tool and time limits
before approval and in `/access`. Say whether that worker's allowance
includes cache reads. Keep cached context visible in the window gauge
even when it is excluded from the allowance. For a
ticket plan, show how many workers can run at once. A ready ticket can
start as soon as a slot opens, even while other workers are still editing.
Switching the provider default leaves an existing effort's limits intact.

If a ticket needs an upstream bundle, show which ticket can use it,
the release name, file count, byte count and a short fingerprint.
Keep that information visible on reconnect and in `/access`. An operator
can supply the exact files without giving the worker network access
or asking it to reproduce a release from research notes.
Reviewers should see where an exact upstream copy landed and which pin
the host checked. Show any edits to the bundle in the ordinary review.

If the first checkout lacks dependencies, identify which command failed.
Retrying uses the same commands. A person moving a blocked direct assignment
to a new release can recover the proposal before any work has landed or
passed checks. Show the new commands and ask for approval again.

If a build with a decision map stops before the first ticket lands, let the person
move the spec, tests, decisions and ticket breakdown together. A glossary
or decision record already written on the original branch stays there.
Explain that the new build will recreate those documents after approval.
If some tickets have landed and others still need edits, show how many
are integrated, where the new branch will start and what can run next.
Keep the later answers that clarified the work. Mark integrated tickets
in the proposal. Offer **Keep paused** and **Continue remaining tickets**.
Continuing checks and reviews the combined result.
An upgrade leaves both sessions open for inspection and starts no work.
If an implementation worker exhausts its budget, say that its unfinished
edits were discarded and a retry starts the assignment from a clean checkout.

When the change already landed and verification stopped, offer
**Continue verification** and **Keep paused**. Show the commit and
explain that continuing can lead to fixes. Leave the original branch
alone when carrying that commit into a fresh effort. A request to
continue can bring back the choice. Asking what happened starts no work.

If the quick check only checks types, the worker can still run the approved
suite to demonstrate a failing test and verify the fix.
The machine assigns ready work, isolates edits and checks the combined
result. If two tickets conflict, a fresh worker reconciles them before
the branch advances. If a recognized I/O error interrupts the final
suite, retry once on the same commit. A second interruption, setup failure
or timeout pauses work. Show which check stopped and how to inspect it.
For example, “The renewal test timed out after 15 seconds” tells the
person what went wrong. Keep the diagnostic excerpt available through
`/checks` after reconnecting.

If the suite reports a defect, a fresh worker gets the diagnostics and
one chance to land a repair. If that worker stops before producing a
candidate, explain that resuming reruns the check first. A passing result
goes straight to review. If the reviewers cannot inspect the whole change,
say what passed, what prevented review and where to inspect the branch.
Keep delivery blocked and omit retry actions that would hit the same limit.

Show which worker carries the interview forward and which starts fresh
from a ticket. When an implementer requests review, show the request
and both reviewers. The person should see what each is checking without
having to run the review skill or relay its findings.

Show progress in terms of the feature, including what can continue while
something else waits. The person can stop the work without having to find
each running agent.

When the client shows a context meter, keep it local to the conversation.
A researcher reading a long document uses its own window. The interview
meter should reflect only what the interviewer actually received and
generated, including any findings brought back into the conversation.

### “What do you need from me?”

Before asking me, check the agreement and investigate what you can
with the tools available. If you need a product decision, ask one
question with a recommendation I can accept by saying yes. Give the
fact and trade-off behind it. If a worker needs to test through another
interface, explain what it would prove that the agreed tests miss.
Report missing access directly. My answer can’t grant a tool.

Show what already landed and what is waiting. The person can
ask “What would that catch?” before deciding. They can then answer in
the same conversation, check the proposed clarification and
approve continuation. Keep checked work across a reconnect. A retry
alone must leave an unanswered question open.

### “I’m back. Where were we?”

Opening the effort shows the approved scope, what landed, what stopped and
the next safe action. Reading status starts no work. If the project changed,
explain the conflict before asking for a choice. If the interruption was
temporary, offer to continue without repeating finished work. The operator
never has to decide which worker holds the authoritative copy.

### “How do I know it works?”

On completion, say whether checks passed and where the work landed.
Make the commit and commands available through `/status`, the check output
through `/checks`, and the separate assessments of product behavior and
repository standards through `/reviews`. Account for requirements
introduced in individual tickets, too. If the checks passed but nobody
tested undo at expiry, call that out. The operator can inspect the evidence
and decide whether the result is acceptable.

Show how many findings each reviewer raised and highlight the most
important one on each side. For a missing behavior, show the agreed
words that require it. A gap the person accepted in the testing plan
does not by itself create a requirement. For a standards violation, show where the
rule is written, what it says and which part of the change violates it.
An implementer can explain why a suggested refactor would make the code
worse. A confirmed defect still needs a fix.
After a correction, rerun the full suite and verify the findings on
that commit. Identify the commit behind each report. A new answer needs
a Spec check even when the code stays the same. A ticket can have landed
while review is blocked. Show it as resolved only when the effort delivers.

A reviewed local branch is the delivery boundary. Publishing, merging or
changing project conventions needs its own authority. If the person asks
what to improve next time, distinguish a change to the working method from
a change to the product. [PR preparation](docs/skills/engineering/pr/SKILL.md)
and [retrospectives](docs/skills/engineering/retro/SKILL.md) are separate
follow-on work.

## How to try this with a first-time operator

Give someone the opening request in a configured project. Let them use the
conversation without coaching. Partway through, ask them to change the
ticket breakdown, close the conversation and return the next day.

Can they tell you **what was agreed, why, what has run and what their
next answer would authorize**? Can they change one decision without
repeating the others? Record every point where they had to ask how the
machinery works. Repeat with a ready ticket to catch a release that makes
simple work unnecessarily elaborate.
