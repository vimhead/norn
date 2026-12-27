# Caller-selected continuation

This code-only example produces a greeting, then passes its workspace-relative file path and summary
to a workflow selected by the caller. Both steps execute in one run. No model,
credentials, local dependencies, or compilation step is required; delivery here
means writing a local file, not contacting an external service.

## Declare and supply

- [producer.ts](producer.ts) declares `next` with `workflowRefSchema` and invokes
  `args.next({ resultPath, summary })`. It names no consumer workflow.
- [caller.ts](caller.ts) provides two consumers: `greetingConsumer.saveJson` and
  `greetingConsumer.saveText`. Each accepts the contributed fields plus `batchId`.
- [app.ts](app.ts) registers both workflow modules.
- [input.json](input.json) selects `greetingConsumer.saveJson` and supplies
  `batchId: "batch-17"` through `next.forwardArgs`.

The consumer reads the greeting file from `paths.workspace` and completes the run
with a delivery file. The [composition reference](../../docs/composition.md#caller-selected-workflow-reference)
owns reference syntax, contribution schemas, and forwarding semantics.

## Inspect and run

[Copy this example](../../docs/resources.md#run-an-example) and [launch app.ts](../../docs/mcp.md#launch-the-application) from its directory.

Call these MCP tools with the server running in the copy. Each line shows a tool name and its arguments.

```text
project.inspect {}
```

Call `greetingProducer.write` with the entire object in [input.json](input.json) as its arguments.

Discovery should report `result.isComplete: true`. Producer inspection exposes the
`resultPath`/`summary` contribution contract; consumer inspection also requires
`batchId`. Use the returned `result.id` for `<run-id>`:

```text
runs.wait {"run":"<run-id>"}
runs.inspect {"run":"<run-id>"}
runs.checkpoints {"run":"<run-id>"}
```

Expected results:

- `result.status: completed` and `result.health: healthy`.
- `result.outcome.workflowId: greetingConsumer.saveJson`.
- Outcome `data` contains `batchId: "batch-17"`, `format: "json"`,
  `greetingPath: "greeting.txt"`, and `deliveryPath: "delivery.json"`.
- Both file paths are relative to the inspected `result.paths.workspace`.
- A `greetingProducer.write -> greetingConsumer.saveJson` transition checkpoint.

Read `delivery.json` in the inspected `result.paths.workspace`; its content should be:

```json
{
  "batchId": "batch-17",
  "summary": "Greeting prepared for Ada.",
  "greeting": "Hello, Ada!"
}
```

## Select another consumer without changing the producer

In the copied `input.json`, change only `next.workflow` to
`greetingConsumer.saveText`. Inspect that consumer, start the producer again, and
wait on the **new** run ID. Its outcome should identify `greetingConsumer.saveText`,
report `format: "text"`, and reference `delivery.txt` containing
`batch-17: Hello, Ada!` followed by a newline. The first run retains its JSON delivery.

For a failure exercise, keep a valid consumer ID but change `forwardArgs` to
`{}`. Start and inspect a new run: it should fail because the consumer requires
`batchId`, with no delivery file. A valid producer contribution alone does
not establish compatibility with the consumer's complete input contract.
