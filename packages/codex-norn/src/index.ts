import {
	createSessionStart,
	sessionStartDirectory,
	sessionStartResponse,
} from "@vimhead.dev/norn-core/host-introduction";

export const sessionStart = createSessionStart({
	sessionDirectory(input) {
		const cwd = sessionStartDirectory(input);
		if (input.source !== "resume") return cwd;
	},
	response: sessionStartResponse,
});
