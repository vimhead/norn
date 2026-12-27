import { serve } from "@vimhead.dev/norn/mcp";
import workflows from "./plugin.ts";

await serve({
	name: "worktree-development-loop",
	workflows,
	config: {
		worktreeDevelopmentLoop: {
			repositoryRoot: "/absolute/path/to/source-repository",
		},
	},
});
