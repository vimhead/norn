import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "vitest";
import { createHookFixture } from "../../../tests/helpers/session-hook.ts";

test("Claude introduces the selected application in the event workspace once per startup", async (context) => {
	const { cwd, invoke } = await createHookFixture(context, "claude");
	for (const source of ["startup", "clear", "compact"]) {
		const { code, stdout, stderr } = await invoke({
			hook_event_name: "SessionStart",
			cwd,
			source,
		});
		assert.equal(code, 0, stderr);
		const { hookSpecificOutput: output } = JSON.parse(stdout);
		assert.equal(output.hookEventName, "SessionStart");
		assert.match(output.additionalContext, /Norn MCP server "team"/);
		assert.match(output.additionalContext, /norn:\/\/docs\/index/);
		assert.match(output.additionalContext, /<id>greet<\/id>/);
	}
	assert.equal(
		await readFile(join(cwd, "launches"), "utf8"),
		"start\n".repeat(3),
	);
});

test("Claude skips delegated sessions, resume and fork without starting an application", async (context) => {
	const { cwd, invoke } = await createHookFixture(context, "claude");
	for (const overrides of [
		{ source: "resume" },
		{ source: "fork" },
		{ agent_id: "child" },
		{ agent_type: "child" },
	]) {
		assert.deepEqual(
			await invoke({
				hook_event_name: "SessionStart",
				cwd,
				source: "startup",
				...overrides,
			}),
			{ code: 0, stdout: "", stderr: "" },
		);
	}
	await assert.rejects(readFile(join(cwd, "launches")), { code: "ENOENT" });
});

test("a failing server does not expose its stderr or inject partial context", async (context) => {
	const { cwd, application, invoke } = await createHookFixture(
		context,
		"claude",
	);
	await writeFile(application, 'throw new Error("private diagnostic")');
	const { code, stdout, stderr } = await invoke({
		hook_event_name: "SessionStart",
		cwd,
		source: "startup",
	});
	assert.equal(code, 1);
	assert.equal(stdout, "");
	assert.match(stderr, /unavailable for "team"/);
	assert.doesNotMatch(stderr, /private diagnostic/);
});
