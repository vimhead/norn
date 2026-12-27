# @vimhead.dev/norn

TypeScript SDK for durable MCP applications. Install with `npm install @vimhead.dev/norn@tip typebox@1`.

```ts
import { serve } from "@vimhead.dev/norn/mcp";
import { review } from "./review.ts";

await serve({ name: "reviews", workflows: [review] });
```

Launch your entrypoint as a stdio server. Read `norn://docs/index` through that server for version-matched guides and runnable examples. Use `norn-pi` for agent authentication.

[Getting started](https://github.com/vimhead/norn#installation) · [Programmatic runtime](https://github.com/vimhead/norn/blob/main/docs/projects.md)
