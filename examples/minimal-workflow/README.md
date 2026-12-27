# Create → run → change a workflow

This code-driven example needs no model, credentials, or compilation step. It writes a greeting file and exposes its text
in the run outcome.

## Create and register

[Install the SDK](../../README.md#installation).
[Create the example directory](../../docs/resources.md#run-an-example) and `cd` into it. Its
entire capability consists of:

- [plugin.ts](plugin.ts): complete callable workflow and argument schema.
- [app.ts](app.ts): explicit workflow registration.

For an existing application import `write` and include it in the array passed to `serve`.

## Inspect and run

Call these MCP tools with the server running in the copy. Each line shows a tool name and its arguments.

```text
project.inspect {}
greet {"name":"Ada"}
```

Discovery should report `result.isComplete: true`. Inspection describes the required
`name` string; the workflow appears as an entrypoint.

Replace `<run-id>` with `result.id` from `greet`:

```text
runs.wait {"run":"<run-id>"}
runs.inspect {"run":"<run-id>"}
```

Expected outcome: `result.status` is `completed`,
`result.outcome.metadata.data.greeting` is `Hello, Ada!`, and
`result.outcome.metadata.data.greetingPath` is `"greeting.txt"`, relative to the
absolute `result.paths.workspace` directory reported by inspection. Read that file
to verify the saved content; `result.path` is the storage root, not this file's base.

## Change and re-exercise

In your copied `plugin.ts`, change:

```ts
const greeting = `Hello, ${args.name}!`;
```

to:

```ts
const greeting = `Welcome, ${args.name}!`;
```

Restart the application, run inspection and start again with the same input, then wait on the **new** run
ID. The new outcome/file should say `Welcome, Ada!`; the first run still
contains `Hello, Ada!`.

Calling `greet` with `{"name":" "}` should fail parameter validation rather
than launch useful work. This tests the declaration, not only the happy-path
implementation.

## Retain the capability

The copied source and registration are the reusable capability. Another caller
can supply a different name through the same entrypoint. Commit those source
files when wanted, not `.norn/<application>/runs/`. For caller-selected continuations rather
than independent runs, see [composition](../../docs/composition.md).
