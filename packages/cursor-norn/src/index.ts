import { createSessionStart } from "@vimhead.dev/norn-core/host-introduction";

export const sessionStart = createSessionStart({
	sessionDirectory(input) {
		if (input.hook_event_name !== "sessionStart")
			throw new Error("Invalid Cursor sessionStart event");
		if (input.agent_id != null || input.agent_type != null) return;
		return process.env.CURSOR_PROJECT_DIR || process.cwd();
	},
	response: (additional_context) => ({ additional_context }),
});
