import { prepareApplication } from "../../../../tests/helpers/mcp.ts";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	writeApplication,
	testRuntime,
	ToolError,
} from "../../../../tests/helpers/mcp.ts";
import { test, type TestContext } from "vitest";
import { NornDetachedExecutor } from "./detached-executor.ts";
import {
	NornExecutorStartup,
	NornExecutorStartupError,
} from "./executor-startup.ts";
import {
	writeRunLaunchRequest,
	type NornRunLaunchRequest,
} from "./launch-request.ts";
import { getRunInfo, NornRunStateStore } from "./run-state.ts";
import { NornRunLease, getRunLeaseHealth } from "./run-lease.ts";

async function createFixture(context: TestContext) {
	const projectRoot = await mkdtemp(join(tmpdir(), "norn-executor-startup-"));
	context.onTestFinished(() =>
		rm(projectRoot, { recursive: true, force: true }),
	);
	await prepareApplication(projectRoot, []);
	const runRoot = join(projectRoot, ".norn/test/runs/startup");
	const request: NornRunLaunchRequest = {
		version: 2,
		type: "run",
		projectRoot,
		id: "startup",
		name: "startup",
		workflowId: "probe",
		args: {},
		createdAt: new Date().toISOString(),
	};
	return { projectRoot, runRoot, request };
}

async function startupFailure(request: Promise<unknown>) {
	try {
		await request;
	} catch (error) {
		assert.ok(error instanceof ToolError);
		const data = error.data as {
			code: string;
			diagnosticsPath: string;
			runId: string;
		};
		assert.equal(data.code, "EXECUTOR_STARTUP_FAILED");
		return { ...data, message: error.message };
	}
	assert.fail("Expected executor startup failure");
}

for (const mode of ["exit", "missing-executable", "timeout"] as const) {
	test(`startup ${mode} is bounded, inspectable, and retains diagnostics`, async (context) => {
		const fixture = await createFixture(context);
		await writeRunLaunchRequest(fixture.runRoot, fixture.request);
		const pidPath = join(fixture.projectRoot, "executor.pid");
		const source =
			mode === "timeout"
				? `(async () => { const { NornRunLease } = await import(${JSON.stringify(new URL("../../dist/internal/run-lease.js", import.meta.url).href)}); await NornRunLease.acquire(${JSON.stringify(fixture.runRoot)}); require("node:fs").writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)); console.error("executor stalled before initialization"); setInterval(() => {}, 1000); })();`
				: 'console.error("injected startup failure"); process.exit(23);';
		const executor = new NornDetachedExecutor({
			registration: "test",
			invocation: [
				mode === "missing-executable"
					? join(fixture.projectRoot, "missing")
					: process.execPath,
				"-e",
				source,
			],
			startupTimeoutMs: 1000,
		});
		await assert.rejects(executor.start(fixture), (error: unknown) => {
			assert.ok(error instanceof NornExecutorStartupError);
			assert.equal(error.details.runId, "startup");
			assert.match(
				error.message,
				mode === "timeout"
					? /did not initialize within/
					: mode === "exit"
						? /code 23/
						: /ENOENT/,
			);
			return true;
		});
		const inspected = await getRunInfo(fixture.runRoot);
		assert.equal(inspected.status, "failed");
		assert.equal(inspected.health, "unhealthy");
		assert.ok(inspected.failed?.error);
		const startup = new NornExecutorStartup(fixture);
		assert.equal((await startup.readResult())?.status, "failed");
		const log = await readFile(startup.diagnosticsPath, "utf8");
		if (mode !== "missing-executable")
			assert.match(log, /injected startup failure|executor stalled/);
		if (mode === "timeout") {
			const pid = Number(await readFile(pidPath, "utf8"));
			assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
			assert.equal(await getRunLeaseHealth(fixture.runRoot), "unhealthy");
			const recoveredLease = await NornRunLease.acquire(fixture.runRoot);
			await recoveredLease.release();
		}
		const call = testRuntime(fixture.projectRoot);
		const run = fixture.request.id;
		assert.equal((await call("runs.wait", { run })).status, "failed");
		assert.equal((await call("runs.metrics", { run })).status, "failed");
	});
}

test("abandoned launches expire even without a manifest or a startup result", async (context) => {
	const fixture = await createFixture(context);
	await writeRunLaunchRequest(fixture.runRoot, {
		...fixture.request,
		createdAt: new Date(Date.now() - 120000).toISOString(),
	});
	const inspected = await getRunInfo(fixture.runRoot);
	assert.equal(inspected.status, "running");
	assert.equal(inspected.health, "unhealthy");
	assert.equal(
		(
			await testRuntime(fixture.projectRoot)("runs.wait", {
				run: fixture.request.id,
			})
		).health,
		"unhealthy",
	);
});

test("partial initialization cannot mask a startup timeout or failure behind a healthy lease", async (context) => {
	const fixture = await createFixture(context);
	await writeRunLaunchRequest(fixture.runRoot, fixture.request);
	await NornRunStateStore.create(fixture.runRoot, {
		projectRoot: fixture.projectRoot,
		id: fixture.request.id,
		name: fixture.request.name,
		entrypointWorkflowId: "probe",
		workspace: join(fixture.runRoot, "current/workspace"),
		current: {
			workflowId: "probe",
			args: {},
			cwd: fixture.projectRoot,
			env: {},
		},
		startedAt: fixture.request.createdAt,
	});
	const lease = await NornRunLease.acquire(fixture.runRoot);
	try {
		const startup = new NornExecutorStartup(fixture);
		await startup.begin();
		await writeFile(
			startup.resultPath,
			JSON.stringify({
				status: "starting",
				at: new Date(Date.now() - 120000).toISOString(),
			}),
		);
		assert.equal((await getRunInfo(fixture.runRoot)).health, "unhealthy");
		await startup.fail("injected partial initialization failure");
		const inspected = await getRunInfo(fixture.runRoot);
		assert.equal(inspected.status, "failed");
		assert.match(inspected.failed!.error, /partial initialization failure/);
	} finally {
		await lease.release();
	}
});

test("Runtime reports child-only loading failures and preserves failed-run inspection", async (context) => {
	const fixture = await createFixture(context);
	await writeFile(
		join(fixture.projectRoot, "plugin.ts"),
		`
import { workflow } from "@vimhead.dev/norn";
import { Type } from "typebox";
if (process.env.NORN_INTERNAL_RUN_ID) throw new Error("injected executor plugin failure");
export default [workflow({ name: "probe", entrypoint: { instructions: "Exercise executor initialization." }, args: Type.Object({}), execute: ({ run }) => run.complete() })];
`,
	);
	await writeApplication(fixture.projectRoot, ["./plugin.ts"]);
	const call = testRuntime(fixture.projectRoot);
	const error = await startupFailure(call("probe"));
	assert.match(error.message, /Executor exited/);
	assert.match(
		await readFile(error.diagnosticsPath, "utf8"),
		/injected executor plugin failure/,
	);
	assert.equal(
		(await call("runs.inspect", { run: error.runId })).status,
		"failed",
	);
	assert.equal(
		(await call("runs.wait", { run: error.runId })).status,
		"failed",
	);
});

test("failed resume startup preserves the gate and permits a fresh attempt after repair", async (context) => {
	const fixture = await createFixture(context);
	const failureFlag = join(fixture.projectRoot, "fail-executor");
	await writeFile(
		join(fixture.projectRoot, "plugin.ts"),
		`
import { existsSync } from "node:fs";
import { workflow } from "@vimhead.dev/norn";
import { Type } from "typebox";
if (process.env.NORN_INTERNAL_RUN_ID && existsSync(${JSON.stringify(failureFlag)})) throw new Error("injected resume startup failure");
export default [workflow({ name: "probe", entrypoint: { instructions: "Exercise resume initialization." }, args: Type.Object({ approved: Type.Boolean() }), gate: { enabled: true, fields: ["approved"] }, execute: ({ args, run }) => run.complete({ data: args }) })];
`,
	);
	await writeApplication(fixture.projectRoot, ["./plugin.ts"]);
	const call = testRuntime(fixture.projectRoot);
	const { id: runId, path: runRoot } = await call("probe", { approved: false });
	const run = { run: runId };
	assert.equal((await call("runs.wait", run)).status, "interrupted");
	await writeFile(failureFlag, "fail");
	const error = await startupFailure(
		call("runs.resume", { ...run, args: { approved: true } }),
	);
	assert.match(
		await readFile(error.diagnosticsPath, "utf8"),
		/injected resume startup failure/,
	);
	const interrupted = await call("runs.wait", run);
	assert.equal(interrupted.status, "interrupted");
	assert.deepEqual(interrupted.interruption?.args, { approved: false });
	await rm(failureFlag);
	await call("runs.resume", { ...run, args: { approved: true } });
	const completed = await call("runs.wait", run);
	assert.equal(completed.status, "completed");
	assert.equal(completed.outcome?.metadata?.data?.approved, true);
	await writeRunLaunchRequest(runRoot, {
		...fixture.request,
		id: runId,
		args: { approved: false },
	});
	const checkpoints = await call("runs.checkpoints", run);
	await call("runs.rollback", { ...run, checkpointId: checkpoints[0].id });
	await assert.rejects(readFile(join(runRoot, "launch-request.json")), {
		code: "ENOENT",
	});
	await call("runs.resume", run);
	assert.equal((await call("runs.wait", run)).status, "interrupted");
	assert.match(
		await readFile(error.diagnosticsPath, "utf8"),
		/injected resume startup failure/,
	);
});
