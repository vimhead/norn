# TypeScript applications

## Create and register

[Install the SDK](../README.md#installation). Put your [workflow declarations](workflows.md) in ordinary modules and choose which ones to register in your executable:

```ts
import { serve } from "@vimhead.dev/norn/mcp";
import { review, publish } from "./workflows.ts";

await serve({
  name: "reviews",
  workflows: [review, publish],
  config: { review: { channel: "engineering" } },
});
```

Include internal steps as well as public entrypoints. Build arrays with imports, spreads or ordinary TypeScript conditions. [Routing](../examples/caller-owned-routing/app.ts) combines modules; [the development loop](../examples/worktree-development-loop/app.ts) supplies scope configuration. Use one shared scope declaration per scope ID. Configuration keys are exact workflow or scope IDs. A value must satisfy its owner's schema. Omit `config` when none is needed. Run-specific overrides use the [MCP request metadata](mcp.md#start-wait-inspect).

## Workspace and execution

`name` identifies the application, not a version. Use ASCII letters, digits, underscores or hyphens; dots are allowed after the first character. Use distinct names for independent applications sharing a directory. Launch from a consistent directory: `paths.project` is the working directory at startup, not the script location. A different launch directory has different runs. Exclude `.norn/` from Git. See [storage](persistence.md#filesystem-boundaries).

Use a file entrypoint and call `serve` once. Keep initialization deterministic and stdout free of application output. Each detached run or resume starts the same application with the same working directory, runtime flags and arguments. Put effects inside workflow steps, not module initialization. A submitted run continues independently of the MCP connection. Workers execute the installed code, not a saved copy. Restart the server after changing code, dependencies or registration; update your client’s cached tool inventory. Recovery uses the application you launch at recovery time.

## Diagnose registration

Use `project.inspect` to see registrations, configuration and validation diagnostics. Duplicate IDs, invalid configuration, reserved tool names and non-object entrypoint schemas block launches. Correct the declarations and restart. An import or initialization failure can prevent the server itself from starting; check stderr. [MCP client setup](mcp.md#launch-the-application).

## Programmatic execution

For a non-MCP executable, use the same registration with `runApplication`. Its callback runs only in the initiating process. For example, in a copy of the [minimal workflow](../examples/minimal-workflow/README.md):

```ts
import { runApplication } from "@vimhead.dev/norn/runtime";
import workflows from "./plugin.ts";

await runApplication(
  { name: "minimal-workflow", workflows },
  async (runtime) => {
    const { id } = await runtime.startRun({
      workflowId: "greet",
      args: { name: "Ada" },
    });
    const result = await runtime.waitRun({ run: id });
    console.log(result.status, result.outcome);
  },
);
```

Use `runtime.inspection` for contracts, `runtime.listRuns()` for history and `runtime.resumeRun({ run, args })` for a gate. See [runtime methods](../packages/sdk/src/runtime.ts) and [recovery](recovery.md).
