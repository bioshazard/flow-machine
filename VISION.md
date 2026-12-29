# Flow Machine

## North star

**Flow Machine turns engineering methodologies into executable, distributable machines.**

The method determines when a person needs to be involved, if at all.
A team can work alongside a machine, step in for specific decisions or
give it authority to work independently within agreed limits.

In [Wayfinder](wayfinder/VISION.md), the practitioner makes product
and engineering decisions. The machine knows when to raise them and how
to carry the answers forward. That gives a newcomer the benefit of the
method before they’ve learned to run it themselves.

Another team might want a headless implementer. Imagine a machine that
watches a team’s backlog, claims eligible tickets, follows the team’s
method within the authority it has been given, reports the outcome and
waits for more work. That’s a possible future machine. Its value would
be consistent execution even when nobody is at the keyboard.

## Shipping the method

Flow Machine lets the author build a method from independently
versioned pieces. Calling an agent from a workflow should be as
straightforward as calling a function, even when the agent needs a whole
conversation to do its job.

The [SDK v1 design](docs/sdk-v1.md) takes stock of what the first full
method taught us, [where it overlaps with other systems](docs/sdk-v1.md#prior-art)
and which promises to test across releases.

## The operator experience spec

For machines people use directly, an **operator experience spec**
describes what someone can accomplish, what they need to know to do it
and what they can count on when the work takes an unexpected turn.
The operator is the person using the method. The author decides how to
deliver it.

Take a request to let customers cancel a subscription. The agent can find
out when access ends today. The operator decides whether that rule should
change. The machine must remember the decision when the operator says
“split this into two tickets.” It must also know that agreeing on the rule
gave it no permission to start a build.

**Which part of the expert’s learning curve did we remove?** Asking
someone to paste the decision into a new session means they still have to
understand the handoff. Silently picking the cancellation policy for them
removes a decision they needed to make. Both fail the spec.

### Write one from a real request

Start with something a practitioner would actually say. Walk through the
first decision, an interruption or change of mind, and the outcome.
At each point, answer four questions.

1. **What must the operator know or decide?** Name any setup someone else
   already did for them. Count that work too.
2. **What will they see?** Give the question, recommendation, evidence or
   result that lets them make the next choice.
3. **Where does an agent’s judgment help?** Leave room for the agent to
   investigate, explain alternatives and propose a course of action.
4. **What must the machine guarantee?** Describe something an observer can
   check after a retry, a disagreement or a change in scope.

Use the shortest example that exposes the distinction. “I approved the
plan, closed my laptop and came back. Show me the plan. No build has
started.” That is enough to test an approval boundary in a terminal, in
T3 or through a scripted client.

### What is worth encoding?

Start by asking what the skills already do. Pocock’s
[Ask Matt](wayfinder/docs/skills/engineering/ask-matt/SKILL.md) helps
the practitioner choose a route. [Implement Spec](wayfinder/docs/skills/engineering/implement-spec/SKILL.md)
already teaches an agent to coordinate parallel work. Turning every
instruction into a state would give the author more code to maintain.
What happens if two workers finish, a third fails and the laptop restarts?
That is where a record of the checked commits earns its keep.

Give the machine responsibility where a mistake would force
the operator to supervise the procedure, reconstruct lost context or undo
an unauthorized action. For example, let an agent propose dependencies.
Have the machine reject cycles and hold blocked work. The operator can
challenge the ordering without having to schedule every worker.

The [Wayfinder operator experience spec](wayfinder/operator-experience.md)
is a worked example. An author can change the interviewing skill, model
or handoff strategy and replay the same situations against both releases.
Did the person have to repeat a decision? Could they inspect the evidence?
Did work stop where they asked? Compare cost and latency alongside those
answers. A shorter conversation that skipped the hard decision is a regression.

The spec belongs beside the workflow in version control. It can stay stable
across many releases. When the operator gains a new responsibility or the
machine gains new authority, change the spec deliberately and explain what
the person will experience differently.

## The graph also manages context

A person can stay in one conversation while the machine gives each
agent a fresh working context. A transition is a chance to decide
what the next step actually needs.

For example, a scout investigating cancellation needs a question and read
access to the project. The interviewer needs the finding and a way to
inspect its source. An implementer needs the agreed rule and a way to find
the decision behind it. None of them needs every failed search.

**A short context is useful only if the next person or agent can still
reach the evidence they need.** A decision can survive in storage and
still be lost to the worker asked to implement it.

The [PStack case study](wayfinder/pstack-case-study.md) follows one
decision from the interview into a draft written by a different release
of the machine. The practitioner stayed in the same T3 thread.

This gives the person continuity while keeping each model's attention
on its job. We can measure how much context crosses a boundary offline.
Whether it reduces total tokens or improves answers depends on the
workload. A scout makes calls of its own, and a fresh session has to
load its instructions. Count both when comparing runs.

## From a model call to a workflow

**Prompt composition is the assembly of a versioned model invocation
contract.** Changing the tools a model can call or the shape of the answer
it must return can change a system as much as editing the words it reads.

That idea comes from [Arize Phoenix](https://arize.com/docs/phoenix/prompt-engineering/concepts-prompts/prompts-concepts).
Phoenix saves message templates, invocation settings, tool definitions and
response format together. A version identifies a snapshot. A tag can move
when an application is ready to adopt another version.

Flow Machine extends the idea to a job that can take many model calls, then
to a workflow that can involve many jobs and people.

| Unit | What the author chooses | What stays live |
| --- | --- | --- |
| Prompt | Project guidance, ordered skills, role instructions, model policy, tool definitions and output contract | The question, conversation and current project data |
| Harness | A prompt plus capability and context policies, budgets, validators and a gate | A particular invocation and the evidence it produces |
| Workflow | A graph, a harness for each agent slot and overall limits | The path through the graph, including any human decisions |

Consider a reviewer that checks whether every account ID appears in an
export. A new version asks the reviewer to compare each ID character by
character. The [offline rollout](examples/orchestrator/reviewer-rollout.ts)
changes that instruction while keeping the worker, patch and approval
rules fixed.

### Where a version takes effect

An author can [pin a skill once and reuse it](lib/runshape/README.md#version-a-prompt)
in several recipes. Updating one recipe leaves the others alone. At build
time Flow Machine checks every referenced text against its digest and embeds
it in the harness. Only the resolved release travels to the application.

A [tool definition](lib/runshape/README.md#version-tools-and-permissions)
records the name, description and argument schema the model sees. A
**capability policy** controls which tools and delegates a job can use
and how many tool calls it can make. The host supplies the implementations
and checks every request against its grants.

For example, revising the delivery worker’s `edit` description to recommend
reading a file first changes the prompt. The host still accepts the same
arguments. Reducing the worker’s call budget changes what it can do while
leaving the prompt alone.

Prompt components can live in Git. Phoenix is a design reference.
We can revisit it for tracing once we know which composition questions
we need the traces to answer.

### What belongs to a release?

The release fixes the behavior and the contract for a harness input.
Each invocation supplies the actual values. A reviewer’s instructions
belong to the release. The diff it receives belongs to the invocation.

In [Wayfinder](wayfinder/release.ts), deciding whether the spec writer
inherits the planning conversation is a [context policy](lib/runshape/README.md#version-context).
Answering a new question changes the conversation while leaving the
policy and release intact.

[How a harness gets its instructions](lib/runshape/resources.md) follows
one project rule from `AGENTS.md` to Pi. It also explains when a portable
harness would need a separate snapshot of the workspace it ran in.

The local registry publishes harnesses and compositions independently.
A composition records a specific harness ID for each slot. A portable
export includes the resolved harnesses so the target can import them into
its own registry.

## The harness completion invariant

**Every completed harness invocation must produce a validated, structured
result.** An actor can combine several results and host observations into
one structured completion event. XState chooses the next state using that
outcome and the machine's current state. This is the first of the
[Flow Machine invariants](INVARIANTS.md).

```text
     agent output ───┐
                     ├──► gate ──► validated result ──► XState
    host evidence ───┘
```

The **harness** defines the job and how to judge its result. Pi runs the
agent. It can see the desired schema from the start, use tools and return
structured output directly. Or it can finish in prose and let a separate,
tool-free call extract the fields the workflow needs. In [bug triage](examples/bug-triage/machine.ts),
only the extractor sees the formatting request. Its JSON stays out of the
working conversation. Both approaches satisfy the same rule. When the
host already knows a fact, such as which command ran, it should supply
that field directly.

The **gate** checks the agent's proposal against evidence the host can
observe. In [delivery](examples/orchestrator/worker.ts), a worker can return
valid JSON saying it produced a candidate. If the host captured no patch,
the gate returns `blocked`. The harness completed successfully and the
workflow learned that work cannot advance.

**A guard must never have to read the transcript to discover the outcome.**
Keep explanations for people. Give the machine explicit fields for every
decision it has to make. If validation fails, take the failure path.
The [SDK completion contract](lib/runshape/README.md#the-harness-completion-contract)
describes what crosses that boundary and how to test it.

**Determinism applies to the transition.** Given the same machine state,
context and event, the same version of the workflow makes the same choice.
Two runs can take different paths because an agent found different evidence,
a person chose another answer or background jobs finished in a different order.

The same idea works one level up. The [batch supervisor](examples/orchestrator/supervisor.ts)
invokes an entire delivery workflow as one child actor. It can use the
outcome to decide whether to claim another item without knowing how the
worker edited files or the reviewer checked the patch.

## Compose a workflow

The **graph** describes when to run ordinary code, invoke an agent, delegate
work, wait for a person or loop back. Each agent job has a named **slot** with
an input and a result contract. Compatible harnesses can fill that slot.

```text
Graph                 Slot             Harness bound to that slot

Delivery              implement  ───►  Worker with file tools in a worktree
                      review     ──┐
                                   ├►  Fresh reviewer given the item and diff
Standalone review     review     ──┘

Wayfinder             interview        ─► Choose a route for the request
(selected slots)      research         ─► Return a cited finding or a blocker
                      spec             ─► Draft a specification and test plan
                      slice            ─► Propose tickets with dependencies
                      implement        ─► Edit and test in one checkout
                      specReview       ─► Compare the change with the agreement
                      standardsReview  ─► Check the repository’s written rules
```

**Flow Machine versions the graph, its bindings and its execution limits together
as one immutable composition release.** The application supplies the actual
tools, session and storage through adapters. A binding can request only
capabilities the host is prepared to grant.

## What can change independently?

| Change | What changes with it |
| --- | --- |
| Give the delivery reviewer a different fixed model | A new composition with the same graph and worker |
| Adopt that reviewer in standalone review | The same reviewer ID in a different composition |
| Change how the supervisor schedules work | A new graph with the same reviewer ID |
| Reword a tool description in a recipe | A new tool and prompt ID with the same capability policy |
| Reduce tool calls from 40 to 12 | A new policy and harness ID with the same prompt |
| Change how the Wayfinder spec writer inherits the interview | A new context policy and release |
| Answer a question during the interview | New project state with the same release |
| Pick another model in a host that allows user selection | The active model changes under the same selection policy |
| Change who may approve a build | New workflow code and a new composition |

## What is wired today

The host binds the validators, executor and gate together with
[`bindHarness`](lib/runshape/sdk/index.ts). It installs all slots with
`bindGraph` and reuses the resulting session opener across turns.
The graph calls a bound harness with
the current session, input, cancellation signal and any live context.
It gets a validated result or a failure.

- The [delivery factory](examples/orchestrator/factory.ts) and
  [standalone review](examples/review/README.md) use the
  [same reviewer](examples/reviewer/index.ts). Its gate checks the evidence
  against the acceptance criteria. Each graph decides what to do with the verdict.
- [Wayfinder](wayfinder/application/machine.ts) carries product decisions
  from an interview through planning, implementation and review. Its
  [release](wayfinder/release.ts) selects the skills and tools for
  each job. A worker can ask for two independent reviews. The application
  checks the combined commit before final review.

The [release format](lib/runshape/core/types.ts) records harness settings and
identifies the graph and contracts by fingerprint. The installed application
provides the executable graph, validators and gates.

We can [publish one reviewer](lib/runshape/README.md#reuse-a-reviewer)
and bind its ID in two graphs. Its ID covers the prompt, model policy,
capabilities, limits and contract fingerprints. Publishing a revised
reviewer leaves both workflows alone. Standalone review can adopt it
first while delivery keeps its original binding.

The prompt follows the same rule. An author can select project guidance
and skills from local files. The [prompt builder](lib/runshape/core/prompt.ts)
uses a fixed order for that pinned text. The harness specifies
[who can activate a skill](lib/runshape/resources.md#when-a-skill-reaches-the-model).
A reviewer can receive it every time or a worker can request it by name.
Changing that choice creates a new harness. Asking for the skill during
a turn is part of the invocation, alongside the live diff or conversation.

## What carries forward

A **process** pins a composition once. A delivery batch or planning project
can span many bounded runs. Checkpoints carry the work forward. Moving the
default affects new processes. A fresh Pi session leaves the project’s
accepted decisions and release intact.

We design forward from the job to the graph, harnesses and running system.
**A trace lets us work backward** from an outcome to the run and the exact
composition that produced it. That gives us a starting point for comparison
and, eventually, evidence for promotion or rollback.

Wayfinder adds a second question. Which human decision made this outcome
desirable? The [decision lookup](wayfinder/test/evidence.test.ts) lets a
worker retrieve the answer behind an assignment. A longer-term goal is to
trace each change back to the revision of the decision it implements.

## What a Flow Machine service could add

The SDK can run a factory locally today. A shared service could host
the release registry and collect traces from many factories. The application
would still run its own graph and enforce its tool permissions.

Suppose a reviewer misses a requirement. Start with that review's trace,
find the exact reviewer version and see which other workflows use it.
Publish a revised reviewer, try it in standalone review, then decide whether
to adopt it in delivery. A team could do all of that without changing the
release pinned to a batch already in progress.
