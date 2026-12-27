# Norn agent with workflow-owned state tools

[Copy this example](../../docs/resources.md#run-an-example) and [launch app.ts](../../docs/mcp.md#launch-the-application) from its directory. This example makes one live model call and requires [authentication for the models declared in `plugin.ts`](../../docs/providers.md).

Call these MCP tools with the server running in the copy. Each line shows a tool name and its arguments.

```text
project.inspect {}
```

Call `sharedState.copy` with the entire object in [input.json](input.json) as its arguments. Use the returned ID below:

```text
runs.wait {"run":"<returned-run-id>"}
runs.inspect {"run":"<returned-run-id>"}
```

[shared-state.ts](shared-state.ts) defines an example-local SQLite store at `join(paths.workspace, "state.sqlite")`. The first step opens it with `SharedState.open({ path, create: true })`; verification reopens it with `create: false`. Its `get`, `getOptional`, and `set` operations validate field values; missing required values fail, and schema defaults do not initialize fields. Each step closes its store in `finally` before returning. No separate database package is needed.

The first workflow writes the source. Its Norn agent receives only read access to the source and write access to the copy through the example's [createStateTools](state-tools.ts) factory. The workflow registers these definitions through `customTools` and selects their names through `tools`, requesting no filesystem task tools. After the agent session closes, a transition checkpoints the values; the next workflow checks exact equality and writes `copy.txt` inside `paths.workspace`. Missing or different output fails instead of trusting the agent's response.

The factory provides `norn_state_list`, `norn_state_get`, and `norn_state_set`. List/get responses page serialized JSON using UTF-16 `offset` and `limit` (1–10000), returning `text`, `nextOffset`, and `revision`. Unset values report `isSet:false`; writes require a granted field and its schema-valid complete value. A separate get followed by set is not a transaction.

| Decision                                                                                                    | GOOD                     | BAD                                     |
| ----------------------------------------------------------------------------------------------------------- | ------------------------ | --------------------------------------- |
| IF combining pages, THEN compare revisions and restart when they differ. ELSE treat the page as a fragment. | Re-read a changed value. | Combine pages from different revisions. |

A successful result contains `data.copyPath: "copy.txt"` and `status: completed`. Resolve that path against the inspected `result.paths.workspace` and compare its bytes with the input source. Normal Pi extension/context loading still applies; this is not an OS sandbox.

| Decision                                                                                                                   | GOOD                                      | BAD                                         |
| -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------- |
| IF changing the agent's role, THEN select its required fields and permissions explicitly. ELSE retain the existing grants. | Add read access to a new input field.     | Attach every stored field to every agent.   |
| IF verifying completion, THEN inspect persisted output. ELSE report the run as unverified.                                 | Compare `copy.txt` with the input string. | Accept `copied:true` without reading state. |
