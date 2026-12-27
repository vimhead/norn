# Recovery and gates

## Inspect before retrying

```text
runs.inspect {"run":"<run>"}
runs.logs {"run":"<run>"}
runs.checkpoints {"run":"<run>"}
```

`<run>` is the ID or generated name returned by start. Inspection exposes status, health, current workflow, failure/interruption, and outcome metadata. `runs.logs` returns an array of events; agent and command evidence is retained in the run's current files. [MCP details](mcp.md) explain launch/wait semantics.

Checkpoints are taken at run start, successful transitions, gate interruptions, and completion. Failure/stopping does not create a new successful boundary. A transition snapshot contains the saved preceding work and the next step's args.

| Observed state                      | Action                                                                                                                                                                  | GOOD                                                              | BAD                                                                         |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `failed` or `stopped`               | IF execution must continue, THEN repair the cause, select an earlier active checkpoint, rollback, and resume without args. ELSE leave the run inactive.                 | Retry delivery from the transition after assessment.              | Resume a failed run directly or restart all assessments.                    |
| `interrupted`                       | IF the declared decision is available within authorization, THEN resume with the permitted argument patch. ELSE retain the interruption and identify the missing input. | An authorized agent evaluates evidence and supplies the decision. | Assume every gate requires a human or edit protected evidence fields.       |
| `pendingResume`                     | IF retry is intended, THEN resume with no args. ELSE leave the restored boundary untouched.                                                                             | `runs.resume` with only `run`.                                    | Try to override arbitrary saved inputs through resume.                      |
| `running` with unhealthy inspection | IF the executor is no longer healthy, THEN inspect ownership and reconcile effects before recovery. ELSE monitor active execution.                                      | Check run health and command evidence before retry.               | Start a competing executor or equate stale status with successful delivery. |

[Run pruning](mcp.md#prune-run-storage) permanently removes recovery history while retaining current evidence by default. Pruned runs expose no checkpoints; rollback reports that the history was pruned.

## Source repair and rollback

Edit the registered workflow source, restart the application, then check its current contract in `project.inspect`:

```text
project.inspect {}
runs.checkpoints {"run":"<run>"}
runs.rollback {"run":"<run>","checkpointId":"<checkpoint-id>"}
runs.resume {"run":"<run>"}
runs.wait {"run":"<run>"}
```

Use the actual `cp_...` ID from checkpoint listing, not an index or invented name. Rollback restores the run's current files and active checkpoint history, then prepares the saved step for resume. A new executor loads current workflow source. It does not restore the source version that created the checkpoint, and saved args/state must remain compatible with the repaired implementation.

Rollback restores only [snapshotted files](persistence.md). It does not undo project-root edits, remote deliveries, or other external effects. Re-execution is not an exactly-once guarantee.

| Decision                                                                                                                                                       | GOOD                                                   | BAD                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------ |
| IF retry can repeat an external effect, THEN reconcile its evidence or use an idempotent effect contract before resuming. ELSE re-execute the saved step.      | Look up the existing delivery receipt by operation ID. | Assume an interrupted HTTP call did nothing.                 |
| IF the defect is in analysis only, THEN choose the draft-to-analysis transition. ELSE choose a boundary before the invalid producer and regenerate its output. | Preserve a valid draft while repairing the analyzer.   | Repeatedly analyze a draft whose evidence is itself invalid. |

The [agent example's repair exercise](../examples/agent-then-analysis/README.md#repair-only-the-analysis-step) demonstrates preserving a live Norn agent result through analysis failure and source repair.

## Saved-run compatibility

New checkpoints are compressed. Existing uncompressed checkpoints remain readable and are not converted automatically. Older runtimes without compressed-checkpoint support cannot restore new checkpoints.

Runs created before the complete-workflow API migration cannot be resumed or rolled back by this alpha. Their saved status remains inspectable, and existing files are preserved. Use the original runtime to continue those runs, or start a new run.

## Declared gates

A workflow can declare:

```ts
gate: { enabled: true, fields: ["decision", "notes"] }
```

Its args schema must include those top-level fields. An optional `gate.describe(context)` callback explains the decision, with the same inferred [workflow context](workflows.md#define-a-workflow) as `execute`; standalone workflows have no `scope` property. The runtime uses pause mode: a gate interrupts **before** execution, including direct starts of a gated workflow.

`runs.resume` params have the form `{"run":"<run-id>","args":{"decision":"accept","notes":"Evidence checked"}}`. With declared `fields`, the patch merges into saved object args and rejects non-gate keys; without `fields`, resume supplies replacement args. The merged/replacement value is schema-validated. A gate is a persisted control boundary, not an automatic human approval mechanism or an authorization system.

Sources: [scheduler and resume](../packages/sdk/src/internal/engine.ts), [saved state and argument patches](../packages/sdk/src/internal/run-state.ts), [snapshot restoration](../packages/sdk/src/internal/run-store.ts), [run operations](../packages/sdk/src/runtime.ts).
