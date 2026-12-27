import { prepareApplication } from "../../../tests/helpers/mcp.ts";
import { testRuntime } from "../../../tests/helpers/mcp.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test(
	"detached resumes wait for the new execution, including slow plugin loading",
	{ timeout: 45000 },
	async (context) => {
		const cwd = await mkdtemp(join(tmpdir(), "norn-resume-test-"));
		context.onTestFinished(() => rm(cwd, { recursive: true, force: true }));
		await prepareApplication(cwd, ["./plugin.ts"]);
		await writeFile(
			join(cwd, "plugin.ts"),
			`
import { workflow, workflowScope } from "@vimhead.dev/norn";
import { Type, type TSchema, type Static, type StaticEncode, type StaticDecode } from "typebox";
import { Value } from "typebox/value";
if (process.env.NORN_INTERNAL_RUN_ID) await new Promise(resolve => setTimeout(resolve, 1800));
const manifestScope = workflowScope({ name: "cli" });
const manifest_decide = manifestScope.workflow({
name: "decide",
entrypoint: { instructions: "Use to supply the test decision." },
args: Type.Object({ answer: Type.Boolean() }),
gate: { enabled: true, fields: ["answer"] , describe: () => "Choose" },
execute: ({ args: args, run: run }) => run.complete({ data: args })
});
export default [manifest_decide];
`,
		);
		const call = testRuntime(cwd);
		const { id: run } = await call("cli.decide", { answer: false });
		assert.equal((await call("runs.wait", { run })).status, "interrupted");
		const checkpoints = await call("runs.checkpoints", { run });
		const resumed = await call("runs.resume", { run, args: { answer: true } });
		assert.ok(["running", "completed"].includes(resumed.status));
		assert.equal((await call("runs.wait", { run })).status, "completed");
		assert.equal(
			(await call("runs.rollback", { run, checkpointId: checkpoints[0].id }))
				.status,
			"pendingResume",
		);
		assert.ok(
			["running", "interrupted"].includes(
				(await call("runs.resume", { run })).status,
			),
		);
		assert.equal((await call("runs.wait", { run })).status, "interrupted");
	},
);
