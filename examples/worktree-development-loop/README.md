# Workspace development loop example

A larger, optional Norn workflow example for one Git repository. Separate planning,
implementation, and review steps let callers inspect saved evidence and recover at
phase boundaries; a gate pauses for a review decision. Neither these roles nor the
directory layout are required by Norn. The [minimal workflow](../minimal-workflow/README.md)
is a single-step starting point.

It registers an entrypoint workflow named **Workspace development loop**. The
workflow:

1. clones the configured repository into `paths.workspace/repo`;
2. passes the repository path and retained file paths through workflow arguments;
3. passes explicit cwd values to agents and commands;
4. plans once, then loops through implementation and automated review;
5. routes automated review through a gated review router;
6. completes on `accept`, fails cleanly on `blocked`, and fails cleanly when the
   max iteration count is reached.

## Source layout

| File or directory                                                                                                                                                  | Role in this example                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| [scope.ts](scope.ts)                                                                                                                                               | Declares the shared namespace and repository configuration.  |
| [plugin.ts](plugin.ts)                                                                                                                                             | Exports the workflows for registration.                      |
| [workflows/development-loop/](workflows/development-loop/index.ts)                                                                                                 | Defines entrypoint inputs and repository setup.              |
| [workflows/planning/](workflows/planning/index.ts), [workflows/implementation/](workflows/implementation/index.ts), [workflows/review/](workflows/review/index.ts) | Define each agent step's inputs and execution.               |
| [workflows/review-router/](workflows/review-router/index.ts)                                                                                                       | Defines editable gate fields and routes the chosen decision. |

## Setup

[Copy this example](../../docs/resources.md#run-an-example) and [launch app.ts](../../docs/mcp.md#launch-the-application) from its directory. Git and
Bash must be on `PATH`. Configure [authentication for the models declared in the workflows](../../docs/providers.md)
before starting; this example makes live model calls.

In [app.ts](app.ts), replace
`config.worktreeDevelopmentLoop.repositoryRoot` with the **absolute path** to a
local Git repository containing at least one commit. Relative paths such as `.`
resolve from the run workspace, not the directory containing app.ts.
The workflow clones committed content at `baseRef`; uncommitted changes,
untracked files, and untracked dependencies are not copied. Choose a task and
checks suitable for a fresh clone.

## Start and inspect

Call these MCP tools with the server running in the copy. Each line shows a tool name and its arguments.

```text
project.inspect {}
worktreeDevelopmentLoop.developmentLoop {"task":"Add tests","baseRef":"HEAD","maxIterations":3}
```

Discovery should report `result.isComplete: true`. Use the returned `result.id` for `<run-id>`:

```text
runs.wait {"run":"<run-id>"}
runs.inspect {"run":"<run-id>"}
```

After planning, implementation, and automated review succeed, expect
`result.status: interrupted` at `worktreeDevelopmentLoop.reviewRouter`, **not** a
completed run. Inspection exposes the iteration, proposed decision, summary, and
`automatedReviewPath` in `result.interruption.args`. A command or agent failure
can end the run before this gate; inspect the failure instead of attempting approval.

## Review and resume

The example's file and repository paths are relative to `result.paths.workspace`,
reported by run inspection. For the interrupted iteration `N`, inspect these files
in that directory:

- `planning/plan.md` — the saved plan.
- `implementation/iteration-N-status.txt` — recorded Git status.
- `review/iteration-N-diff.txt` — recorded working-tree diff.
- `review/iteration-N-automated.json` — the agent's proposed decision and summary.

Inspect the actual clone as well:

```bash
WORKSPACE=<result.paths.workspace-from-inspection>
git -C "$WORKSPACE/repo" status --short
git -C "$WORKSPACE/repo" diff HEAD -- .
```

Check new files, any commits made since the selected base revision, and evidence
for the task's required checks. An automated `accept` is a recommendation, not
proof that the task succeeded.

Only `decision` and `summary` are gate-editable fields:

| Decision  | Result after resume                                                                                                                       |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `accept`  | Complete with outcome data `status: done`, including at the iteration limit.                                                              |
| `revise`  | Run the next implementation/review iteration, then interrupt again. At `maxIterations`, fail with outcome data `status: needs-attention`. |
| `blocked` | Fail with outcome data `status: blocked` and the supplied summary.                                                                        |

For an authorized acceptance decision after checking the work:

```text
runs.resume {"run":"<run-id>","args":{"decision":"accept","summary":"Verified changes and relevant checks."}}
runs.wait {"run":"<run-id>"}
runs.inspect {"run":"<run-id>"}
```

To request changes, supply `decision: "revise"` and concrete feedback in `summary`;
repeat the review/resume procedure at the next interruption. Use `blocked` with
the reason work cannot proceed. Leave the run interrupted until a decision is
available. The [gate reference](../../docs/recovery.md#declared-gates) defines
resume input and protected fields.

## Verify and retain the result

After acceptance, expect `result.status: completed`, `result.health: healthy`, and
`result.outcome.workflowId: worktreeDevelopmentLoop.reviewRouter`. Outcome metadata
includes `data.planPath`, `data.reviewPath`, `data.status: done`,
`data.repositoryPath: "repo"`, and the iteration count. The review file is
`review/iteration-N-decision.json`, retaining the chosen decision and
`automatedReviewPath`.

The resulting repository is `repo` inside the inspected `result.paths.workspace`. There is no
automatic step to merge, push, or copy its changes back to the original repository;
retain or transfer the wanted changes before deleting the run. This workspace is
[not a filesystem sandbox](../../docs/persistence.md#filesystem-boundaries).

For failed runs and source repairs, use the existing
[inspection, rollback, and resume procedure](../../docs/recovery.md#source-repair-and-rollback).
