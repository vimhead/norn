# Norn

Build durable MCP applications from ordinary TypeScript workflows. Your executable registers its capabilities. Clients invoke workflows by ID, inspect persisted runs, answer gates and recover work after the client exits.

## Installation

Use Node.js 22.19+ and an ESM application (`"type": "module"`).

```sh
npm install @vimhead.dev/norn@tip typebox@1
```

Copy [app.ts](examples/minimal-workflow/app.ts) and [plugin.ts](examples/minimal-workflow/plugin.ts) into the application. Register `node /absolute/path/to/app.ts` as a stdio MCP server in the workspace where you want runs stored. Call `greet` with `{"name":"Ada"}`, then `runs.wait` with `{"run":"<returned id>"}`. No model credentials are needed for this example.

[Application registration](docs/projects.md) · [MCP clients](docs/mcp.md) · [Agent authentication](docs/providers.md) · [All guides and examples](docs/README.md)

## Host introductions

For proactive workflow discovery, install the adapter for your host and bind it to a named stdio server in your own extension or session hook. The live application supplies the documentation and catalogue. Use distinct names for independent servers.

- [Pi](https://github.com/vimhead/norn/tree/main/packages/pi-norn) — `@vimhead.dev/pi-norn`
- [Claude Code](https://github.com/vimhead/norn/tree/main/packages/claude-norn) — `@vimhead.dev/claude-norn`
- [Codex](https://github.com/vimhead/norn/tree/main/packages/codex-norn) — `@vimhead.dev/codex-norn`
- [Cursor](https://github.com/vimhead/norn/tree/main/packages/cursor-norn) — `@vimhead.dev/cursor-norn`

Pi's `registerNorn` also registers the MCP server. For other hosts, register the server in native MCP settings alongside the `sessionStart` hook. These adapters are optional; they do not change how standalone applications or Norn workers run.

## Development

```sh
pnpm install --frozen-lockfile
pnpm format:check
pnpm pack:dry
pnpm test
```

Build with `pnpm build` before running an example from this checkout. Use a disposable workspace and point the MCP client at the example's absolute `app.ts` path. Do not commit `.norn/` or generated distributions.

### Adapter integration tests

With Docker running and Node.js 24.4+, build the unpublished `@vimhead.dev/utgard` development dependency in the sibling checkout once:

```sh
(cd ../utgard && npm ci && npm run build)
pnpm test:integration
```

Use `pnpm test:integration pi claude-code` or `pnpm test:integration codex` to select adapters. The regular checks above do not require Docker or the Utgard checkout.

The matrix builds this working tree in Linux, then runs the pinned CLIs offline against local model servers. It checks first-request introductions, workflow execution, conversation continuity, simultaneous personal and project bindings, and fresh-session changes. The Codex suite explicitly allows the generated fixture hooks for these invocations; it does not test interactive hook approval.
