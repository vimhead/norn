# Claude Code adapter for Norn

Use when adding live workflow introductions to Claude Code sessions. Install the adapter in the project that owns the hook:

```sh
npm install @vimhead.dev/claude-norn@tip
```

Create `start.mjs` beside your dependencies:

```js
import { sessionStart } from "@vimhead.dev/claude-norn";
await sessionStart({
  name: "team",
  command: "node",
  args: ["/absolute/path/to/app.ts"],
});
```

Register the server in `.mcp.json`:

```json
{
  "mcpServers": {
    "team": { "command": "node", "args": ["/absolute/path/to/app.ts"] }
  }
}
```

Add this SessionStart hook to `.claude/settings.json`:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup|clear|compact",
        "hooks": [
          {
            "type": "command",
            "command": "node \"/absolute/path/to/start.mjs\""
          }
        ]
      }
    ]
  }
}
```

The hook reads one native SessionStart event on stdin and writes `hookSpecificOutput.additionalContext` on stdout. Keep stdout free of other output. The hook introduces the server; it does not register it. Use the same name, command, arguments and environment in both places. Startup, clear and compaction refresh the introduction; resume, fork and delegated sessions are skipped.

Restart the session after changing the application.

`args` (an array of strings) and `env` (string overrides) are optional. Pass an executable, not a shell command. Use absolute application paths so that the session directory remains the workspace for runs.
