# Pi adapter for Norn

Use when registering a Norn stdio application in trusted outer Pi sessions. Install the adapter in the project that owns the extension:

```sh
npm install @vimhead.dev/pi-norn@tip
```

Create `.pi/extensions/team.ts` where the adapter package is resolvable:

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerNorn } from "@vimhead.dev/pi-norn";

export default function team(pi: ExtensionAPI) {
  registerNorn(pi, {
    name: "team",
    command: "node",
    args: ["/absolute/path/to/app.ts"],
  });
}
```

Pi registers the server and appends its documentation and public workflow catalogue to the existing system prompt. Do not register the same server again in `.pi/mcp.json`. Call `registerNorn` once per distinct server name. Untrusted projects and Norn worker sessions are skipped.

Run `/reload` after changing the application. If the introduction fails, inspect the server with `project.inspect` and check its launch settings.

`args` (an array of strings) and `env` (string overrides) are optional. Pass an executable, not a shell command. Use absolute application paths so that the session directory remains the workspace for runs.
