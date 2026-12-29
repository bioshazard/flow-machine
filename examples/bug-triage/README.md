# Bug triage

Can XState decide whether to request more information or draft an issue
using only the structured findings from a review?

Run from the [repository root](../../README.md) after setup.

```sh
bun examples/bug-triage/cli.ts "Open Reports and click Export CSV. The page displays a 500 error."
bun examples/bug-triage/cli.ts "Open Reports and click Export CSV. I expected a CSV download. Instead the page shows a 500 error."
bun test ./examples/bug-triage
```

The [machine](machine.ts) asks Pi for a prose review. A second request extracts
three booleans from that review using strict JSON Schema. XState stores the
validated result in `context.facts` and evaluates a guard in `deciding`.

```text
reviewing → extracting → deciding
                         ├─ all three true → drafting → drafted
                         └─ any false      → needsDetails
```

The first report produced the following result in a live run.

```json
{
  "state": "needsDetails",
  "facts": { "hasSteps": true, "hasExpected": false, "hasActual": true },
  "questions": ["What did you expect to happen?"]
}
```

The machine generates questions locally for the missing facts. When all
three facts are present, `drafting` invokes Pi a third time with the original
report. The CLI prints the draft without filing an issue.

Schema validation checks the shape of the model's assessment. The model can
still misread a report. The [routing tests](machine.test.ts) hold the prose
constant and vary only the JSON to verify the guard independently.
