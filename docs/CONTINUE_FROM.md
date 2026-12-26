# Continuing a run from any block

On the run page, select a block in the timeline. The block's details at the
top of the activity panel have a **▶ Continue from here** button. It moves the
run to that block and runs from there. You confirm first: the question names
the blocks that are passed over or run again.

![A failed run with "Deploy to staging" selected: Continue from here](images/continue-from.png)

Use it to:

- jump past blocks you already did by hand, for example after deploying to
  staging yourself from the web shell;
- go back and run a block again after you changed something, for example the
  prompt of a **Run agent** block or a value under **Values for later blocks**;
- run the last blocks of a finished run again, for example the push and PR
  blocks after a fix.

Overriding what a condition block decides is a different feature: it changes
where a condition sends the run, not where the run is now.

## What happens

```mermaid
flowchart TD
    A["Continue from block T"] --> B{"Run status"}
    B -- "running" --> C["Stop the block that runs now"]
    B -- "waiting" --> D["Dismiss its open approval"]
    B -- "failed, cancelled, succeeded" --> E["Nothing to stop"]
    C --> F{"Where is T?"}
    D --> F
    E --> F
    F -- "after the block the run is at" --> G["Blocks from the current one up to T<br/>are recorded as skipped by hand"]
    F -- "the current block, or before it" --> H["T and the blocks after it run again<br/>their old outputs stay readable until they do"]
    G --> I["Reset the going-back counters<br/>release a Pause before on T"]
    H --> I
    I --> J["stepIndex = T, run continues"]
```

- **Passed-over blocks** read like any skipped block: `steps.<id>.skipped` is
  true and `steps.<id>.output` is empty. Their reason in the log is
  *skipped by hand: the run continued from "…"*.
- **Blocks that run again** count another attempt in their timing. Until a
  block runs again, later templates still see its output from before.
- **Going back** with a condition block (`maxRepeats`) counts from zero again,
  as after a retry.
- **Pause before** on the chosen block does not stop the run again: picking
  the block is the go-ahead. It pauses as usual on later starts.
- **Succeeded runs** start again at the block. Nothing is passed over, because
  the run is already past its last block.

The button is missing when the run is queued, or when its files were cleaned
up (see [CLEANUP.md](CLEANUP.md)): blocks would then run in an empty folder.

The log records the move as **Continued from a block**, with the block it
started from and the blocks it passed over.

## API

`POST /api/runs/:id/continue-from` with body `{ "stepId": "<block id>" }`.
Answers `400` without a block id, `404` for an unknown run and `409` when the
run cannot continue (unknown block, queued, cleaned up).

## Code

| Where | What |
| --- | --- |
| `server/src/engine/engine.ts` `continueFrom`, `moveTo` | Stops or dismisses, records skipped blocks, moves `stepIndex`, continues |
| `server/src/http/api.ts` | The endpoint |
| `web/src/run-view/run-steps.ts` `continueFromPlan` | Whether the button shows, its label and the question it asks |
| `web/src/run-view/StepDetails.tsx` | The button |
| `server/test/continue-from.test.ts`, `web/test/run-steps.test.ts` | Tests |
