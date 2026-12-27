# Documentation resources

Read `norn://docs/index` through your harness's MCP resource reader. Follow its links to guides and examples on the **same server**. Reading documentation does not load a workflow project. The server instructions point to the index without adding manuals to the initial prompt.

| Resource                                     | Content                       |
| -------------------------------------------- | ----------------------------- |
| `norn://docs/index`                          | Topic and example index       |
| `norn://docs/workflows`                      | Workflow authoring guide      |
| `norn://docs/readme`                         | Installation and setup        |
| `norn://examples/minimal-workflow/README.md` | Runnable example instructions |
| `norn://examples/minimal-workflow/plugin.ts` | Example source                |
| `norn://source/packages/sdk/src/api.ts`      | Public SDK contracts          |

Use `resources/list` for the full inventory and `resources/read` with an advertised URI for the content. With the [JavaScript client](mcp.md#javascript-client-and-other-harnesses):

```js
const { contents } = await client.readResource({ uri: "norn://docs/index" });
console.log(contents[0].text);
```

## Run an example

Check the SDK version with `runtime.inspect`. [Install the matching SDK and TypeBox](../README.md#installation) where the example can import them.

1. Choose an example in the index and read its README. For the [minimal workflow](../examples/minimal-workflow/README.md), the resource prefix is `norn://examples/minimal-workflow/`.
2. List the resources under that prefix. Write the example's source and configuration files into a new writable directory, preserving each path after the prefix, including subdirectories. For the minimal example, write `plugin.ts` and `app.ts`. Exclude `.norn/<application>/runs/` from Git.
3. Launch [the copied app.ts](mcp.md#launch-the-application) in that directory and follow the example's instructions. For the minimal workflow, call `greet` with `{"name":"Ada"}`, then `runs.wait` with the returned run ID.

IF a harness truncates a resource, THEN read it with the JavaScript client above before using its contents. ELSE use the returned text directly. For example, check a complete TypeScript file before running it rather than writing a truncated snippet.
