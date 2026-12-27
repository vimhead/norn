# MCP applications

## Launch the application

[Register workflows](projects.md) in your own application. Configure your MCP client to launch it from the desired workspace. For example:

```json
{
  "mcpServers": {
    "reviews": { "command": "node", "args": ["/absolute/path/to/app.ts"] }
  }
}
```

Use the client's native configuration format. Check the application name and SDK version with `runtime.inspect`. Update the SDK through the application's package manager and restart. Use `norn-pi` for [provider setup](providers.md).

## MCP tools

Use the harness's MCP discovery or `tools/list` for current tool names, descriptions,
input schemas and output schemas. Each project entrypoint appears under its workflow ID. Examples show **tool name and JSON
arguments**, not shell commands. For example, from a writable copy of the
[minimal workflow](../examples/minimal-workflow/README.md):

```text
project.inspect {}
greet {"name":"Ada"}
```

In these guides, `result` means the tool's returned value. MCP clients receive
`structuredContent` and a text representation. For legacy clients, check the
advertised schema: non-object outputs such as arrays and strings are wrapped
as `{"result": ...}`. Check for protocol errors and `isError` first. Norn
operation failures include a symbolic `code` and `message` in the error details.

Keep stdin open while awaiting replies. A client can make multiple calls over
one connection. The server supports MCP 2026-07-28 and legacy initialization.
Runs and checkpoints belong to the project, not the connection. A fresh client
can inspect or resume a run using the original ID. `runs.logs` returns a snapshot;
repeat the call to refresh it.

## Discover registered contracts

MCP `tools/list` shows entrypoints registered at startup. Each description comes from
`entrypoint.instructions`; the input schema describes the workflow's encoded arguments. Clients may show tools directly or require a tool search.
Internal steps are not tools. Run `project.inspect` for `workflows` (including internal steps),
gate fields, configuration schemas, keys and [registration diagnostics](projects.md#diagnose-registration).
An incomplete project blocks workflow calls. Restart after changing definitions.

## Start, wait, inspect

Call the workflow tool with its arguments directly. It returns a run record, including
`id`, `name` and `path`. Clients supporting MCP request metadata may pass run-specific
configuration overrides in `_meta["vimhead.dev/config"]`, keyed by workflow or scope
configuration key. An argument named `config` is ordinary workflow input.

Both start and resume wait for the detached executor to
initialize. The run may already have interrupted or finished by then.

```text
runs.wait {"run":"<run-id>"}
```

`runs.wait` returns after execution stops and releases the run lock, or when a running executor becomes unhealthy. Check
`result.status`, `result.health`, `result.outcome` and `result.failed`.
Clients can request progress notifications during a wait. Cancelling the wait does not stop the executor. If your harness times out, inspect the run by ID rather than starting another one.
`runs.inspect` returns immediately. `result.paths.project` and
`result.paths.workspace` are absolute directories; `result.path` is the storage
root. Verify outputs in `result.outcome.metadata` using the workflow's own path
conventions. A successful exchange does not establish task success.

Executor startup is bounded to 60 seconds. Startup failures report
`EXECUTOR_STARTUP_FAILED` in `code` with `runId`, `runRoot` and
`diagnosticsPath`. This log retains stdout and stderr separately for each
launch attempt outside checkpoint rollback. A failed launch remains
inspectable even before a manifest exists.

IF startup fails before the initial checkpoint exists, THEN inspect `diagnosticsPath`, repair the cause, and start a new run. ELSE use the [saved checkpoints](recovery.md) for recovery. For example, fix a missing dependency and start again; do not wait indefinitely for a failed executor. A resume that fails during project loading preserves the prior gate or retry boundary, so it can be retried after repair.

`runs.stop` requests termination; `runs.kill` forces it. `runs.delete` deletes
an inactive run and its evidence. None undoes external effects. See
[recovery](recovery.md) for gates and rollback.

## Prune run storage

```text
runs.prune {"dryRun":true,"deleteRuns":false,"olderThan":"7d"}
```

Both `dryRun` and `deleteRuns` are required. Preview with `dryRun: true`.
Set it to false to apply changes. Checkpoint pruning preserves current files,
logs, sessions and outcomes, but removes recovery history permanently.
`deleteRuns: true` removes entire eligible runs instead.

Only failed or completed runs without an executor are eligible. Age is
measured from completion or failure. `olderThan` defaults to `24h` and accepts
a non-negative number followed by `ms`, `s`, `m`, `h`, `d` or `w`.
`all: true` ignores age, requires `deleteRuns: true` and excludes `olderThan`.
Review each entry of `result.runs` for `planned`, `pruned`, `skipped` or
`failed` and the reason. One failure does not stop other eligible runs.

| Decision                                                                                                                                                  | GOOD                                               | BAD                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | --------------------------------------------------------- |
| IF failed runs may need recovery, THEN retain their checkpoints or select an age beyond the repair window. ELSE prune after reviewing the dry-run result. | Preview `olderThan: "7d"` before deleting history. | Treat checkpoint pruning as reversible.                   |
| IF entire runs will be deleted, THEN preserve unique outputs elsewhere first. ELSE keep current files with default pruning.                               | Export private commits before `deleteRuns: true`.  | Assume completed means outputs were integrated elsewhere. |

## Documentation resources

Start with `norn://docs/index`. See [documentation resources](resources.md) for guide URIs and instructions for running an example.

## Workflow introduction

The `norn://project/entrypoints` MCP resource returns caller guidance and an XML advertisement of project
entrypoints. Each `<workflow>` contains an escaped `<id>` and
`<instructions>`. No entrypoints yields an empty string.
Invalid registration fails rather than returning partial context.
[Application startup](projects.md#workspace-and-execution) evaluates module-level code.
Request this introduction only in trusted projects.

## JavaScript client and other harnesses

Use the official `@modelcontextprotocol/client` v2 package from a copy of the minimal workflow:

```js
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const client = new Client(
  { name: "workflow-caller", version: "1" },
  { versionNegotiation: { mode: { pin: "2026-07-28" } } },
);
try {
  await client.connect(
    new StdioClientTransport({
      command: "node",
      args: ["app.ts"],
      cwd: process.cwd(),
    }),
  );
  const reply = await client.callTool({
    name: "greet",
    arguments: { name: "Ada" },
  });
  if (reply.isError) throw new Error(JSON.stringify(reply.content));
  console.log(reply.structuredContent);
} finally {
  await client.close();
}
```

Sources: [MCP tools and resources](../packages/sdk/src/internal/mcp-server.ts), [operations](../packages/sdk/src/runtime.ts).
