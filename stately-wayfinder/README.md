# Stately Wayfinder

Can saving a plan accidentally start a build? This sibling machine checks
[Wayfinder](../wayfinder/README.md) from outside the running application.
It uses [Stately Agent](https://github.com/statelyai/agent/blob/next/docs/verify-in-place.md)
and XState 6 in its own package. Wayfinder still runs on XState 5.

From the repository root, with Bun and Git installed, run

```sh
bun install --frozen-lockfile
bun run verify:stately
```

CI runs the same check. The first run installs the sibling's locked dependencies.
No model login, T3 session or live project is needed.

## Would you ship a change to review effort?

After the install above, run `cd stately-wayfinder && bun run compare`.
Add `--json` for the model search, execution reports and registry decisions.

The [experiment](experiment.ts) changes one setting, the spec reviewer's
reasoning effort, from high to low. Both compositions pass the same five
scenarios. A temporary registry promotes the candidate from revision 1 to 2.

Now a deliberately faulty host translates “save this plan” into “build it.”
We repeat that scenario on the same candidate and keep the other four
results. The code passes its checks and both reviewers see it. **The
operator never authorized a build.** The verifier catches the worker
starting while the model is still saving. A second registry records the
rejection and stays on revision 1.

Only the [execution report](../lib/runshape/eval/verification.ts) supplies
promotion evidence. The fault is marked in that report. Neither rehearsal
touches a real release. Scripted responses let us test the handoff but
tell us nothing about the relative cost or judgment of the two settings.

## Two ways to catch a mistake

**Explore the rules.** [The machine](machine.ts) follows one small change
from a proposed revision through approval, implementation, a full check
and two clean reviews. A failed check allows one repair. A second failure
blocks delivery.

[The search](verify.ts) tries current and stale revisions, both approval
choices, two commit IDs, both check results and either reviewer order.
It must finish its search within 16 branch points. It fails if the search
is incomplete or if any of these states is reachable.

- Implementation without permission to build the current revision
- Review before a passing check on the landed commit
- Delivery without both reviewer invocations on that checked commit

[The tests](checks.ts) also break the approval guard in two copies of the
machine. Stately must find a one-event path into implementation for each
mistake. One accepts a plan-only request. The other accepts permission for
an obsolete plan.

**Check the implementation.** [The recorder](record.ts) runs production
Wayfinder with scripted model responses, disposable Git worktrees, real
project checks and SQLite. It passes only [observations](contract.ts) to
the verifier. The five cases cover delivery, reopening a saved plan before
explicit approval, rejecting a stale approval, a successful repair and a
failed repair. Tests also corrupt copies of those observations to confirm
that the verifier rejects missing or mismatched evidence.

## What this establishes

The reachability results apply to the model and the listed inputs. The
recordings establish agreement for those runs. Review events record which
commit each reviewer received. Both scripted reviewers return clean findings.
This leaves reviewer judgment, multi-ticket scheduling, focused re-review
and interruption during integration outside the experiment.
