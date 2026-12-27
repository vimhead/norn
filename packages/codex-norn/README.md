# Codex adapter for Norn

Use when adding live workflow introductions to Codex sessions. Install the adapter in the project that owns the hook:

```sh
npm install @vimhead.dev/codex-norn@tip
```

Create `start.mjs` beside your dependencies:

```js
import { sessionStart } from "@vimhead.dev/codex-norn";
await sessionStart({
  name: "team",
  command: "node",
  args: ["/absolute/path/to/app.ts"],
});
```

Register the server in `.codex/config.toml`:

```toml
[mcp_servers.team]
command = "node"
args = ["/absolute/path/to/app.ts"]
required = true
```

Add this SessionStart hook to `.codex/hooks.json`:

```json
{
  "hooks": {
    "SessionStart": [
      {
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

The hook reads one native SessionStart event on stdin and writes `hookSpecificOutput.additionalContext` on stdout. Keep stdout free of other output. The hook introduces the server; it does not register it. Use the same name, command, arguments and environment in both places. Review the hook in interactive Codex before relying on it in headless sessions. Codex retains the introduction in conversation history, so the hook skips resume events. Start a fresh conversation to introduce a newly installed application or refresh the catalogue.

Restart the session after changing the application.

`args` (an array of strings) and `env` (string overrides) are optional. Pass an executable, not a shell command. Use absolute application paths so that the session directory remains the workspace for runs.
