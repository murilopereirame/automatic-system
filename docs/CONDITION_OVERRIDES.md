# Changing a condition during a run

Sometimes a run is about to take the wrong branch: the tests are flaky and you
know the change is fine, staging is already deployed by hand, or a condition
keeps sending the run back to Claude. You can change how a condition is decided
**for that one run** from the run page, without editing the workflow.

It works on both kinds of condition (see [EXPRESSIONS.md](EXPRESSIONS.md)):

| Block | What you can pick |
|-------|-------------------|
| Condition block | Check the workflow expression, check another expression, **treat it as true** (go to its "When true" target), or **treat it as false** (go to its "When false" target) |
| Any block with **Run only if** | Check the workflow expression, check another expression, **always run this block**, or **always skip this block** |

Tick **Only the next time the run reaches this block** to use the change once.
After that check the block goes back to the workflow condition. Without it the
change stays until you pick **Check the workflow condition** again.

## Where to find it

Open the run, select the block in the block timeline, and open **Condition for
this run** above its activity. The card's summary line says whether the block
uses the workflow condition or what you changed it to. It is there while the
run is open (queued, running, waiting, failed or cancelled) and its files are
not cleaned up.

![Condition for this run on a condition block](images/condition-override.png)

## When the change applies

The engine checks a condition when the run reaches the block, so the change
applies the next time that happens:

```mermaid
flowchart TD
  set["You save a change<br/>(run page or API)"] --> where{Where is the run?}
  where -- "before the block" --> reach["Applies when the run reaches it"]
  where -- "at the block, waiting or paused before it" --> reach
  where -- "failed at the block<br/>(e.g. out of repeats)" --> retry["Applies when you press Retry"]
  where -- "at the block and running,<br/>or past it" --> back["Already decided. Applies if the run<br/>comes back to it (a condition going back,<br/>a rejected approval)"]
  reach --> decide
  retry --> decide
  back --> decide
  decide{"decideCondition<br/>(condition-override.ts)"}
  decide -- "branch picked" --> branch["true or false, nothing is checked"]
  decide -- "expression" --> expr["your expression is checked"]
  decide -- "no change" --> wf["the workflow expression is checked"]
  branch --> once{"once?"}
  expr --> once
  once -- yes --> drop["change removed from the run"]
```

A typical use: a condition that sends the run back to Claude until the tests
pass has used up its repeats and the run failed. Pick **Treat it as true**,
press **Retry**, and the run goes on down the "When true" branch.

Picking a branch still follows the block's targets. Going back to an earlier
block still counts against **Go back at most**, so a loop you force stays
limited.

## What the run records

- The change is kept on the run in `context.conditionOverrides`, by block id,
  as `{ "expression": "..." }` or `{ "branch": "then" | "else" }`, with
  `"once": true` when it is for one check. It is never written to the workflow
  or to a formula.
- Saving and clearing a change are logged as **Condition changed for this run**
  and **Condition reset**.
- The `condition` event of the block says who decided (`source`: `workflow`,
  `expression` or `branch`). The block's output gets `overridden: "expression"`
  or `overridden: "branch"`, so later blocks can tell, and the block timeline
  shows e.g. **True (changed for this run) → Deploy**.
- A block skipped because you picked **Always skip** says so in the log: "a
  person chose to skip it in this run".

## API

| Method | Path | Body |
|--------|------|------|
| `PUT` | `/api/runs/:id/conditions/:stepId` | `{ "expression": "steps.tests.output.exitCode == 0" }` or `{ "branch": "then" }`, optionally `"once": true` |
| `DELETE` | `/api/runs/:id/conditions/:stepId` | none: back to the workflow condition |

Both answer with the run. A block without a condition, an unknown block, both
or neither of `expression` and `branch`, an expression that does not parse or
reads an unknown name, a finished run or a cleaned-up run are refused with 409
and a message.

## Code

| File | What it does |
|------|--------------|
| `server/src/condition-override.ts` | `decideCondition` (used by the engine for `if` and by the condition block), `validateOverride`, `hasCondition` |
| `server/src/engine/engine.ts` | `setConditionOverride`, `checkIf` |
| `server/src/steps/condition.ts` | The condition block, which asks `decideCondition` |
| `web/src/components/RunConditionCard.tsx` | The card on the run page |
| `web/src/run-view/condition-choices.ts` | The choices of the card and their wording (tested in `web/test/condition-choices.test.ts`) |
| `server/test/condition-overrides.test.ts` | Engine and API tests |
