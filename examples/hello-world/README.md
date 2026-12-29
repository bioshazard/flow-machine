# Hello world

Can a second model request return the complete first answer as JSON without
changing the text?

Run from the [repository root](../../README.md) after setup.

```sh
bun examples/hello-world/cli.ts                     # hello
bun examples/hello-world/cli.ts --json              # {"text":"hello"}
bun examples/hello-world/cli.ts --json "Explain a promise in one sentence."
bun test ./examples/hello-world
```

The [machine](machine.ts) first asks Pi for a plain answer. In `answered`,
XState checks the CLI flag. Plain mode finishes immediately. With `--json`,
the `formatting` actor passes the full answer as the only user message to a
fresh agent. The formatting instructions go in the system message.

Codex returns a strict JSON object. The shared library validates its shape.
The example then checks that `text` matches the original answer exactly.
A valid object can still contain a changed answer, so the [tests](machine.test.ts)
cover both schema failures and changes to the text.

This example spends a second model request to demonstrate the handoff. For
simple wrapping, local serialization is cheaper. [Bug triage](../bug-triage/README.md)
uses the second request to extract information that affects the workflow.
