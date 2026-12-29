# Wayfinder

[Matt Pocock’s `/wayfinder`](docs/skills/engineering/wayfinder/SKILL.md)
maps the decisions behind a big change. This independent [Flow Machine](../README.md)
implementation runs that map in XState and connects it to
[Pocock’s wider development workflow](docs/README.md).

**Open the Flow Machine checkout in T3 Code and paste this into your agent thread.**

```text
Follow docs/t3.md to add Wayfinder to T3 Code.
Help me sign in to Codex through Pi. Stop after setup.
```

Start a new Wayfinder thread in your project.

> I want customers to be able to cancel their subscriptions themselves.

Should customers keep access until their paid period ends? You decide.
Wayfinder carries your answer into the spec and tickets. Approve a build
and it implements, tests and reviews the change on a local branch.

[![Wayfinder Machine. Research, interviews and prototypes inform your decisions. Each answer updates the map until the specification is ready to draft.](../docs/images/wayfinder-machine.png)](application/planning.ts)

[Manual setup](../docs/t3.md) · [Operator guide](docs/operator-guide.md) · [Why we built it](VISION.md)
