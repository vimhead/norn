import { serve } from "@vimhead.dev/norn/mcp";
import workflows from "./plugin.ts";

await serve({ name: "coordinating-multiple-agents", workflows });
