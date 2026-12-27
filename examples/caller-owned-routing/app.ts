import { serve } from "@vimhead.dev/norn/mcp";
import assessment from "./assessment.ts";
import revision from "./revision.ts";
import router from "./router.ts";

await serve({
	name: "caller-owned-routing",
	workflows: [...assessment, ...revision, ...router],
});
