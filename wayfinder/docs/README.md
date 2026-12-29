# Matt Pocock’s SDLC guidance

Start with [Ask Matt](skills/engineering/ask-matt/SKILL.md). It explains
how a request moves from an idea to working software and when to take
a different route. [Phase boundaries](skills/engineering/ask-matt/PHASE-BOUNDARIES.md)
explains how to decide what the next agent needs to know.

| Question | Read |
| --- | --- |
| How do we settle an idea in a repo? | [Grill with docs](skills/engineering/grill-with-docs/SKILL.md), [Grilling](skills/productivity/grilling/SKILL.md), [Domain modeling](skills/engineering/domain-modeling/SKILL.md) |
| What if planning takes multiple sessions? | [Wayfinder](skills/engineering/wayfinder/SKILL.md), [Research](skills/engineering/research/SKILL.md) |
| What if we need to try it first? | [Prototype](skills/engineering/prototype/SKILL.md), [Logic](skills/engineering/prototype/LOGIC.md), [UI](skills/engineering/prototype/UI.md), [Handoff](skills/productivity/handoff/SKILL.md) |
| What do we agree to build? | [To spec](skills/engineering/to-spec/SKILL.md), [To tickets](skills/engineering/to-tickets/SKILL.md) |
| How do we build one ticket or the whole graph? | [Implement](skills/engineering/implement/SKILL.md), [Implement spec](skills/engineering/implement-spec/SKILL.md), [TDD](skills/engineering/tdd/SKILL.md), [Codebase design](skills/engineering/codebase-design/SKILL.md) |
| How do we check, ship and learn? | [Code review](skills/engineering/code-review/SKILL.md), [PR](skills/engineering/pr/SKILL.md), [Retro](skills/engineering/retro/SKILL.md) |
| What if we start with an incoming issue or a bug? | [Triage](skills/engineering/triage/SKILL.md), [Diagnosing bugs](skills/engineering/diagnosing-bugs/SKILL.md) |
| How does the project define its tracker and conventions? | [Setup](skills/engineering/setup-matt-pocock-skills/SKILL.md), [Local tracker](skills/engineering/setup-matt-pocock-skills/issue-tracker-local.md), [GitHub](skills/engineering/setup-matt-pocock-skills/issue-tracker-github.md), [GitLab](skills/engineering/setup-matt-pocock-skills/issue-tracker-gitlab.md) |

## Source and scope

The baseline for Flow Machine 0.57.0 is
[mattpocock/skills at 688f28b1fffc493a91d0d92f4a41ec1a8a853194](https://github.com/mattpocock/skills/tree/688f28b1fffc493a91d0d92f4a41ec1a8a853194).
The selected Markdown files under [skills](skills/) and the [MIT license](LICENSE)
match the upstream Git blobs byte for byte. The snapshot covers the main flow,
its entry routes, tracker conventions and supporting references. It omits
executable templates, agent metadata and unrelated skills.

This directory is the reading copy for audits. The [runtime skills](../vendor/README.md)
are selected separately. Updating this snapshot has no effect on a running
machine. To refresh it, choose an upstream commit, compare the routes in
Ask Matt with this index, copy the relevant files at their upstream paths,
verify their Git blob IDs and update the commit link here.
