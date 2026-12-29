# Flow Machine [![CI](https://github.com/bioshazard/flow-machine/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/bioshazard/flow-machine/actions/workflows/ci.yml)

**Run versioned [Pi](https://pi.dev) agent harnesses as XState actors.**

## Quick start in T3 Code

Open this repo in T3 Code and paste this into chat.

```text
Follow docs/t3.md to add Wayfinder to T3 Code.
Help me sign in to Codex through Pi. Stop after setup.
```

In your project, select **[Wayfinder](wayfinder/README.md)** as your ACP provider.

[![XState × Pi. The review actor takes ReviewInput. On completion, event.output supplies the verdict that routes the machine to approved or changes_requested.](docs/images/xstate-pi.png)](examples/review/machine.ts)

[![Model, instructions, skills, tools, context and output schema form a versioned harness. The graph binds it to the review slot between implementation and a decision.](docs/images/composition.png)](examples/orchestrator/definition.ts)

[![Wayfinder Machine. A decision map routes questions to research, an interview or a prototype. Your answers update the map until the specification is ready to draft.](docs/images/wayfinder-machine.png)](wayfinder/application/planning.ts)

[![T3 Code × ACP. Flow Machine exposes the whole state machine through the Agent Client Protocol. Select Wayfinder as one coding agent in T3 Code.](docs/images/t3-code-acp.png)](docs/t3.md)

[Build a workflow](docs/getting-started.md) · [SDK](lib/runshape/README.md) · [Manual setup](docs/t3.md) · [Original pitch](https://x.com/biosdotdev/status/2092333790857150551) · [MIT](LICENSE)
