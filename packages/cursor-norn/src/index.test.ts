import assert from "node:assert/strict";
import { test } from "vitest";
import { createHookFixture } from "../../../tests/helpers/session-hook.ts";

test("Cursor returns additional_context from the application in CURSOR_PROJECT_DIR", async (context) => {
	const { invoke } = await createHookFixture(context, "cursor");
	const { code, stdout, stderr } = await invoke({
		hook_event_name: "sessionStart",
	});
	assert.equal(code, 0, stderr);
	const { additional_context } = JSON.parse(stdout);
	assert.match(additional_context, /norn:\/\/docs\/index/);
	assert.match(additional_context, /<id>greet<\/id>/);
});

test("Cursor ignores delegated sessions", async (context) => {
	const { invoke } = await createHookFixture(context, "cursor");
	assert.deepEqual(
		await invoke({ hook_event_name: "sessionStart", agent_id: "worker" }),
		{ code: 0, stdout: "", stderr: "" },
	);
});
