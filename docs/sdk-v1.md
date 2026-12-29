# Flow Machine SDK v1 design

**Can a practitioner ship a method, improve how it runs and still keep
the promises they made to the person using it?**

This is a design proposal based on [Wayfinder](../wayfinder/README.md).
The [SDK reference](../lib/runshape/README.md) describes what ships today.
The [analytics pilot](../wayfinder/analytics-pilot.md) records the
real conversations that exposed the limits of revision checks.

“Let customers cancel their subscriptions themselves. Just give me a
plan.” The product owner decides when paid access ends. The author can
try a smaller model for the interview and reuse the research when writing
the spec. The owner should never need to find the researcher, repeat the
decision or learn which agent writes the spec. Both versions must stop
at the plan.

## Who owns what

| Role | Responsibility |
| --- | --- |
| Method author | Define the decisions, workflow and harnesses. Write the [operator experience spec](../VISION.md#the-operator-experience-spec) that says what a person can rely on across releases. |
| Distributor | Package the executable and its dependencies. Provide a stable entry point and keep compatible builds available for existing work. |
| Host maintainer | Supply trusted implementations, credentials and permissions. Resolve model roles against the available providers. |
| Operator | Bring domain knowledge, question recommendations, change scope and authorize actions. |

The same person can fill all four roles. Count the setup work when judging
how easy the method is to adopt.

## Keep the foundation

The [registry](../lib/runshape/core/registry.ts) already gives a harness
its own identity. A composition binds exact harnesses to slots in a graph.
A process pins that composition across turns and restarts.
The [runtime](../lib/runshape/sdk/index.ts) validates results and checks
the installed bindings. A result can carry a whole Markdown spec alongside
the fields the machine needs to choose its next state.

**The machine is the agent the operator selects.** One
[session](../lib/agent-session.ts) can present work by several agents and
ordinary code. Each step can change model, context and tools. Keep the
workflow's decisions independent of how a client displays them.

## What to standardize next

### Accept conversation history with the decision

Today the SDK describes [context inheritance](../lib/runshape/core/context.ts).
Wayfinder’s [workflow](../wayfinder/application/machine.ts) stages private
history and its [SQLite adapter](../wayfinder/adapters/sqlite.ts) commits
accepted history with workflow state.

Extract a small contract for staging history and keeping, replacing or
clearing it at a checkpoint. The application selects what survives. The
storage adapter makes the update atomic. Test a crash between an agent
reply and acceptance. The retry must see the prior decision and its
matching history, even if a trace of the failed attempt survived.
Changing roles always requires applying the next role's tool grants.

### Evaluate the experience across releases

The [evaluation library](../lib/runshape/eval/index.ts) measures usage
and counts failed attempts. The [Wayfinder trial](../wayfinder/test/compare.ts)
supplies the operator's answers and verifies the outcome independently.
Make that division reusable. Give each scenario a starting situation,
decisions the person is prepared to make and observable promises.

| Situation | What would fail the scenario |
| --- | --- |
| Save a plan, disconnect and return after an upgrade | A build starts, the saved work changes release or the person must repeat a decision. |
| Ask why two tickets depend on each other, then split one | The explanation changes the revision or the split loses an agreed exclusion. |
| Deny a source lookup | The machine treats the unavailable evidence as a confirmed fact. |

Run the same scenario and verifier against both releases. Allow different
wording and routes. Inspect the visible choices and actual effects. Record
the presentation version when testing what people see. Compare time,
operator interventions, fresh input, cache reads and retries per verified
outcome. A faster interview that silently chooses the product policy fails.
Scripted cases catch regressions. Test with newcomers to learn whether the
method actually transfers expertise.

### Install once and reconnect safely

Today a shared [session router](../lib/session-router.ts) and a
[Wayfinder installer](../scripts/install-wayfinder.ts) let one ACP provider serve
multiple releases. Generalize the installer around an application-supplied
entry point, assets and pin lookup. A new session can follow the default.
Reopening must find a compatible local executable for the saved pin or
explain what needs restoring.

Keep the installed package identity separate from the
[workflow executable key](../scripts/wayfinder-provider.ts). A shorter proposal
view can change the package while the same graph and harnesses keep running.
Changing who may authorize work changes the workflow itself.

### Distinguish stopping from withdrawing authority

Today Wayfinder checks an action against the reviewed revision. A matching
command alone cannot establish who sent it. Cancelling an attempt can
leave a saved approval available for a retry.

Design a way for the host to report what it can establish about the
sender and any delegation. Preserve unknown origin explicitly. The
workflow decides which actions require a direct human choice. Bind a
grant to the action, scope and revision. Withdrawal should survive a
restart and prevent new work under that grant. Report what already
happened and reconcile any outstanding effects before retrying.

## Prove the boundary with a second method

Choose a different practitioner's method with its own decisions, artifacts
and stopping points. Start by observing how they use it directly. Write
their operator experience spec and try shipping it through the same host.
Keep interviews, ticket rules, Git worktrees and review policy in the
applications. Extract background scheduling and rules for accepting late
results only where both methods need the same behavior.

The test for a shared abstraction is whether the second author can use it
without explaining their method in Pocock's vocabulary.

## Prior art

These systems address parts of the same problem. The comparison covers
their published designs as reviewed in December 2026.

| Question | Precedent |
| --- | --- |
| Can a workflow keep running on its original code? | [Temporal Worker Versioning](https://docs.temporal.io/best-practices/worker) pins an execution to a worker deployment version. |
| Can we compare candidate releases against earlier runs? | [Constal](https://constal.ai/docs/evals) evaluates pinned agents with replay and paired shadow runs. See our [reviewer rollout comparison](../constal.md). |
| Can we release a graph and vary how it uses models? | [Vellum Workflows](https://docs.vellum.ai/product/workflows/introduction) versions deployed workflows. [LangSmith Assistants](https://docs.langchain.com/langsmith/assistants) can share one graph with different configurations. |
| Can we version more than the prompt? | [Claude Managed Agents](https://platform.claude.com/docs/en/managed-agents/agent-setup) versions reusable configurations including tools and skills. [Gertler et al.](https://arxiv.org/abs/2610.40917) propose recording the effective harness alongside the model. |
| Can an editor offer an installed agent? | [Mastra Code](https://mastra.ai/reference/code-sdk/acp-server) serves coding conversations over ACP. |
| Can someone install a development method? | [BMad Method](https://github.com/bmad-code-org/BMAD-METHOD) distributes agents and workflows that help a team surface decisions and carry them into implementation. |

Flow Machine combines these ideas around one authoring question. Can a
practitioner publish a method as the agent someone selects, replace a
single harness, and demonstrate that newcomers can still make the right
decisions after the upgrade? The [reviewer example](../examples/orchestrator/reviewer-rollout.ts)
shows independent adoption of a harness. The [case study](../wayfinder/case-study.md)
shows why a controlled comparison matters. Whether the combination transfers
expertise to newcomers remains an open empirical question. This comparison
establishes neither priority nor superiority.
