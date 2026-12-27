import { serve } from "@vimhead.dev/norn/mcp";
import producer from "./producer.ts";
import caller from "./caller.ts";

await serve({
	name: "caller-selected-continuation",
	workflows: [...producer, ...caller],
});
