# Cursor adapter for Norn

Use when adding live workflow introductions to Cursor sessions. Install the adapter in the project that owns the hook:

```sh
npm install @vimhead.dev/cursor-norn@tip
```

Create `start.mjs` beside your dependencies:

```js
import { sessionStart } from "@vimhead.dev/cursor-norn";
await sessionStart({
  name: "team",
  command: "node",
  args: ["/absolute/path/to/app.ts"],
});
```

Register the server in `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "team": { "command": "node", "args": ["/absolute/path/to/app.ts"] }
  }
}
```

Add this sessionStart hook to `.cursor/hooks.json`:

```json
{
  "version": 1,
  "hooks": {
    "sessionStart": [{ "command": "node \"/absolute/path/to/start.mjs\"" }]
  }
}
```

The hook reads one native sessionStart event on stdin and writes `additional_context` on stdout. Keep stdout free of other output. The hook introduces the server; it does not register it. Use the same name, command, arguments and environment in both places. Approve the MCP server in Cursor. The adapter uses `CURSOR_PROJECT_DIR` when set, otherwise the hook process directory.

Restart the session after changing the application.

`args` (an array of strings) and `env` (string overrides) are optional. Pass an executable, not a shell command. Use absolute application paths so that the session directory remains the workspace for runs.
