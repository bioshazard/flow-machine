# Flow Machine and Constal

A patch turns the identifier `007` into `7`. Reviewer A checks the file
format and approves it. Reviewer B checks the exact text and flags the lost
zeroes. You want to try B in [standalone review](examples/review/run.ts)
first, then test it in [delivery](examples/orchestrator/definition.ts).
After promotion, new batches should use B. Yesterday's batch should finish
with A, even after a restart.

Run the [offline example](examples/orchestrator/reviewer-rollout.ts) with
`bun examples/orchestrator/reviewer-rollout.ts`. The model is scripted so
you can see the effect of changing one instruction on the same review input.

## What changes when you publish B?

In Flow Machine, the [reviewer](examples/reviewer/index.ts) has its own content
ID. Publishing B leaves both workflows on A. Each workflow adopts B by binding
its `review` slot to that ID in a new release. The [registry](lib/runshape/core/registry.ts)
verifies the complete set of harnesses and the graph fingerprint together.
A [delivery batch](examples/orchestrator/factory.ts) selects its release once
and keeps it across runs. The [trace](lib/runshape/sdk/index.ts) identifies
both the composition and the harness actually invoked.

In Constal, an [Agent](https://constal.ai/docs/agents) has a stable address.
Version labels can be reused. The **deployment revision** identifies what
ran. By default, a new Run takes the current revision. A live Run keeps its
revision unless an operator [explicitly upgrades it](https://constal.ai/docs/agents/deploy).
For the batch above, one long-lived Run could keep A across waits and
restarts. Starting a fresh Run per item in the same Session would require
additional routing to guarantee that result.

The distinction is **what you can publish independently**. Flow Machine lets you
[publish a complete harness once and bind its exact ID into several graphs](lib/runshape/README.md#reuse-a-reviewer).
The Constal SDK and deployment docs reviewed here describe versioned subtasks
and Agent revisions. They don't document an equivalent harness registry.

## How much overlaps?

Constal's [TypeScript SDK 6.20.0](https://cdn.jsdelivr.net/npm/@constal/sdk@6.20.0/publish/index.d.ts)
supports model turns with instructions, context, history and tools.
`TurnGate` can check a proposed action before tools run, evaluate the result
and supply feedback for a retry. [Durable agents](https://constal.ai/docs/agents/durable)
advance serializable state through explicit steps. Both designs let code
decide what happens after an agent responds.

| Operational question | Flow Machine | Constal |
| --- | --- | --- |
| Who supplies the executable? | The application supplies compatible code. The [fingerprint](lib/runshape/source/index.ts) identifies the required build. | The [platform](https://constal.ai/docs/agents/deploy) builds and serves an immutable revision. |
| What survives a crash? | The application restores its checkpoint. The [trace](lib/runshape/sdk/recovery.ts) marks unfinished work interrupted. | The [runtime](https://constal.ai/docs/sdk/durable-execution) uses a journal to recover operations during replay. |
| What supports promotion? | The [local policy](lib/runshape/README.md#what-authorizes-a-label-change) checks freshness and release identity. It trusts the supplied evaluation. | The platform offers [replay and shadow evaluations](https://constal.ai/docs/evals), deployment gates and [canary rollouts](https://constal.ai/docs/agents/deploy). |

## Could a user run it inside T3?

With [Wayfinder](wayfinder/README.md), the workflow **is the agent**
the user selects in T3. Its Agent Client Protocol (ACP) adapter can show
a build proposal, receive a decision and report progress from several
workers in one thread. The workflow checks the decision against the
proposal before starting work.

Constal can [publish a web UI](https://constal.ai/docs/resources/dynamic-uis)
and [stream a Run](https://constal.ai/docs/runs/stream). I found no documented
ACP command for T3 in the SDK or CLI. To use our transport, implement its
[session interface](lib/agent-session.ts) against the Run API. Persist the
mapping from the ACP session to the Constal Session and active Run, stream
updates back to T3 and [resolve each wait](https://constal.ai/docs/runs/waits-and-controls)
by its promise ID. On reconnect, list open waits to recover a question
even if the client missed the first prompt.

The original comparison covered Runshape 0.35.0 (now Flow Machine),
Constal SDK 6.20.0 and CLI 1.3.6 on December 25, 2026. The offline
walkthrough and Wayfinder example reflect later changes to Flow Machine.
