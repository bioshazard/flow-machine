# Working on Flow Machine

Start with [the invariants](INVARIANTS.md) when changing how a workflow,
harness or adapter behaves. The document links each commitment to its
history, regression tests and known gaps. Run `bun run test:invariants`
for the focused offline checks.

For changes to what a person sees, decides or authorizes, check the
workflow's operator experience spec. [Wayfinder](wayfinder/operator-experience.md)
is the worked example.
