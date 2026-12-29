# Skill sources

The Markdown files and [MIT license](LICENSE) come from
[mattpocock/skills at 688f28b](https://github.com/mattpocock/skills/tree/688f28b1fffc493a91d0d92f4a41ec1a8a853194).
Each file was checked against the Git blob ID for that commit.
Only the Markdown skill and reference files used by the workflow
are included. Agent metadata is omitted.

[Release bindings](../release.ts) inject the pinned text and append local
instructions. The machine handles the tracker, approvals, context selection,
Git operations and delegation. The original documents remain unchanged.

For intake, [entrySkill](../recipes.ts) selects the `ask-matt` guidance
on prototype detours, build size, ready tickets, research and Wayfinder. Mapping
uses the full `wayfinder` skill. Research uses `research`. A prototype
worker receives `prototype` together with the reference for its branch.
The workflow passes the brief and result as structured data at each
handoff. For the two reviewers,
[reviewSkill](../recipes.ts) selects the sections of `code-review` for
each assignment. The experimental `shared` profile includes both complete
skills in its common prefix.

Interview and grilling include [domain modeling](skills/engineering/domain-modeling/SKILL.md)
and its glossary and ADR formats. The agent identifies settled terms and
asks about consequential decisions. The host captures the prose in the
effort and defers repository writes to the approved local build.

## What the host adds

**The skills teach the method.** Keep a [local instruction](../recipes.ts)
when the agent needs to know who does the work, what it can access or
how to pass a result to the next step. For example, Wayfinder works on one
decision ticket at a time. [Grilling](skills/productivity/grilling/SKILL.md)
can ask several independent questions about that decision in one round.
The host can carry the whole round in one `text` field.

| Job | Why it needs local instructions |
| --- | --- |
| Discussion | This job has no skills. It can use host tools when the operator connects them. It distinguishes requests for explanation from proposed answers and edits. The host controls the actions available at each pause. |
| Interview | Turn the conversation into a route. Keep [logic experiments](skills/engineering/prototype/LOGIC.md) and [UI choices](skills/engineering/prototype/UI.md) open until the person gives a verdict or leaves. An explanation preserves the current proposal. |
| Scout | Grilling delegates fact finding to a fresh context. The scout gets a standalone question and either project files or a single authorized source. It returns a finding or explains what is missing. |
| Map | Check the person's reply to the proposed destination. Survey the open decisions before translating them into changes to the private tracker. Read individual tickets from the current revision as needed. Preserve IDs, prerequisites and scope across revisions. |
| Grill | Keep the round on the active ticket. Read related tickets from the current map when needed. Lead a proposed answer with its outcome for the decision index. Use `pause` to save progress. Distinguish an answer, a human assumption and a request to revisit the map. |
| Research | The worker cites committed files and authorized sources it read. The host links a separate Markdown note to the answer and keeps it in local storage. Git publication requires separate authority. |
| Logic prototype | The host renders a state table as an offline demo. It needs named actions, transitions and scenarios. |
| UI prototype | The host builds a private checkout and checks variant navigation. The result supplies the route, files and switcher identifiers. |
| Spec | Write the product spec in Markdown. Keep build permission and the ticket breakdown separate. Draft the [test seams](skills/engineering/to-spec/SKILL.md) with the [coverage and gaps](skills/engineering/tdd/SKILL.md) for each. The host asks for agreement before ticket drafting. |
| Ticket slicing | Write Markdown assignments. Keep stable IDs so the host can show changes and run the [breakdown review](skills/engineering/to-tickets/SKILL.md) with numbered tickets and named blockers. |
| Implementation | Work in one authorized checkout. Use the configured check. When the complete change is available, request both fresh reviewers through `review_change`. The host owns commits, integration and any follow-up. Profiles that pair calls can submit an edit and its check together during TDD. |
| Spec review | Interpret the supplied diff, prototype decisions and check results. Ask the operator to resolve conflicting requirements. Reserve findings for defects a worker can correct. |
| Standards review | Discover conventions in the base documentation. Quote the rule for a violation. Pass judgment calls to the implementer as suggestions. |

The host restricts tools, owns delegation and keeps publication separate.
The `shared` profile names the applicable skills for each job that receives
the common library. Discussion and the project scout receive no skills. The `lazy` profile lets the interviewer and
implementer load supporting skills on demand.

### Checking a skill handoff

For [implement](skills/engineering/implement/SKILL.md), the
[release test](../release.test.ts) checks both reviewer grants. The
[Pi test](../adapters/pi.test.ts) exercises the tool call and its return
value. The [ACP test](../test/acp-v2.test.ts) observes both child sessions
while the requesting worker is still active. The host reviews the combined
commit when a worker only has part of the change.

### What the workers can reach

- A planner can scout while turning an earlier agreement into a map.
  A researcher can open a prerequisite’s full note. It still needs to
  read primary evidence before citing a new finding.
- The slicer can open one project issue at a time when the connector
  has a single-issue reader. T3 supplies the discussion it can return.
  The fixed-project GitLab reader supplies a title and description only.
- [To tickets](skills/engineering/to-tickets/SKILL.md) allows a wide
  refactor to defer passing checks until final integration. The slicer
  marks the affected edits and a final verification ticket in the
  proposal. The [host](../test/deferred.test.ts) runs the full check
  on the actual combined commit before starting either reviewer.
- Both implementation roles can load the [codebase design vocabulary](skills/engineering/codebase-design/SKILL.md)
  on demand. Only the main skill is included. Its two follow-up exercises
  are outside this binding. Focused test runs require a supported Bun
  command. Other runners can use the approved full suite for behavioral
  tests even when the intermediate command only checks types.

The [Wayfinder scope rule](skills/engineering/wayfinder/SKILL.md#out-of-scope)
shows the division of responsibility. The agent and operator judge whether
two requests describe the same work. Once an exclusion is saved, the
[map](../domain/planning.ts) can keep that ticket ID closed through
replanning. A different ID with similar wording still needs judgment.
