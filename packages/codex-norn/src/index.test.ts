import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "vitest";
import { createHookFixture } from "../../../tests/helpers/session-hook.ts";

test("Codex introduces the application on startup and reuses the saved context on resume", async (context) => {
	const { cwd, invoke } = await createHookFixture(context, "codex");
	const event = { hook_event_name: "SessionStart", cwd };
	const { code, stdout, stderr } = await invoke({
		...event,
		source: "startup",
	});
	assert.equal(code, 0, stderr);
	const { hookSpecificOutput } = JSON.parse(stdout);
	assert.equal(hookSpecificOutput.hookEventName, "SessionStart");
	assert.match(hookSpecificOutput.additionalContext, /<id>greet<\/id>/);
	assert.deepEqual(await invoke({ ...event, source: "resume" }), {
		code: 0,
		stdout: "",
		stderr: "",
	});
	assert.equal(await readFile(join(cwd, "launches"), "utf8"), "start\n");
});

test("Codex rejects a mismatched hook instead of launching in the wrong directory", async (context) => {
	const { cwd, invoke } = await createHookFixture(context, "codex");
	const { code, stdout } = await invoke({
		hook_event_name: "UserPromptSubmit",
		cwd,
	});
	assert.equal(code, 1);
	assert.equal(stdout, "");
});
