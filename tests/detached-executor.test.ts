import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "vitest";
import { NornDetachedExecutor } from "../packages/cli/src/internal/detached-executor.ts";
import {
	NornExecutorStartup,
	NornExecutorStartupError,
} from "../packages/cli/src/internal/executor-startup.ts";
import {
	writeRunLaunchRequest,
	type NornRunLaunchRequest,
} from "../packages/cli/src/internal/launch-request.ts";
import {
	getRunInfo,
	NornRunStateStore,
} from "../packages/cli/src/internal/run-state.ts";
import {
	NornRunLease,
	getRunLeaseHealth,
} from "../packages/cli/src/internal/run-lease.ts";

const cliPath = fileURLToPath(
	new URL("../packages/cli/bin/norn.mjs", import.meta.url),
);

async function createFixture(context: TestContext) {
	const projectRoot = await mkdtemp(join(tmpdir(), "norn-executor-startup-"));
	context.onTestFinished(() =>
		rm(projectRoot, { recursive: true, force: true }),
	);
	await writeFile(
		join(projectRoot, "norn.project.json"),
		'{"version":1,"workflows":["./plugin.ts"]}',
	);
	const runRoot = join(projectRoot, ".norn/runs/startup");
	const request: NornRunLaunchRequest = {
		version: 2,
		type: "run",
		id: "startup",
		name: "startup",
		workflowId: "probe",
		args: {},
		createdAt: new Date().toISOString(),
	};
	return { projectRoot, runRoot, request };
}

async function invokeCli(input: {
	cwd: string;
	args: string[];
	input?: unknown;
}) {
	return new Promise<{ code: number | string; stdout: string; stderr: string }>(
		(resolve, reject) => {
			const child = execFile(
				process.execPath,
				[cliPath, ...input.args],
				{ cwd: input.cwd, timeout: 10000 },
				(error, stdout, stderr) => {
					if (error?.killed) return reject(error);
					resolve({ code: error?.code ?? 0, stdout, stderr });
				},
			);
			child.stdin!.end(
				input.input === undefined ? "" : JSON.stringify(input.input),
			);
		},
	);
}

for (const mode of ["exit", "missing-executable", "timeout"] as const) {
	test(`startup ${mode} is bounded, inspectable, and retains diagnostics`, async (context) => {
		const fixture = await createFixture(context);
		await writeRunLaunchRequest(fixture.runRoot, fixture.request);
		const pidPath = join(fixture.projectRoot, "executor.pid");
		const source =
			mode === "timeout"
				? `(async () => { const { NornRunLease } = await import(${JSON.stringify(new URL("../packages/cli/dist/internal/run-lease.js", import.meta.url).href)}); await NornRunLease.acquire(${JSON.stringify(fixture.runRoot)}); require("node:fs").writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)); console.error("executor stalled before initialization"); setInterval(() => {}, 1000); })();`
				: 'console.error("injected startup failure"); process.exit(23);';
		const executor = new NornDetachedExecutor({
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
		const waited = await invokeCli({
			cwd: fixture.projectRoot,
			args: ["runs", "wait", fixture.request.id],
		});
		assert.equal(waited.code, 0, waited.stdout);
		assert.equal(JSON.parse(waited.stdout).run.status, "failed");
		const metrics = await invokeCli({
			cwd: fixture.projectRoot,
			args: ["runs", "metrics", fixture.request.id],
		});
		assert.equal(metrics.code, 0, metrics.stdout);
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
	const waited = await invokeCli({
		cwd: fixture.projectRoot,
		args: ["runs", "wait", fixture.request.id],
	});
	assert.equal(waited.code, 0, waited.stdout);
	assert.equal(JSON.parse(waited.stdout).run.health, "unhealthy");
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

test("CLI reports child-only loading failures and preserves failed-run inspection", async (context) => {
	const fixture = await createFixture(context);
	await writeFile(
		join(fixture.projectRoot, "plugin.ts"),
		`
import { workflow } from "@vimhead.dev/norn";
import { Type } from "typebox";
if (process.argv.includes("execute-run")) throw new Error("injected executor plugin failure");
export default [workflow({ name: "probe", entrypoint: { instructions: "Exercise executor initialization." }, args: Type.Object({}), execute: ({ run }) => run.complete() })];
`,
	);
	const started = await invokeCli({
		cwd: fixture.projectRoot,
		args: ["runs", "start", "probe"],
	});
	assert.equal(started.code, 1);
	const error = JSON.parse(started.stdout).error;
	assert.equal(error.code, "EXECUTOR_STARTUP_FAILED");
	assert.match(error.message, /injected executor plugin failure/);
	assert.match(
		await readFile(error.diagnosticsPath, "utf8"),
		/injected executor plugin failure/,
	);
	const inspected = await invokeCli({
		cwd: fixture.projectRoot,
		args: ["runs", "inspect", error.runId],
	});
	assert.equal(inspected.code, 0, inspected.stdout);
	assert.equal(JSON.parse(inspected.stdout).run.status, "failed");
	const waited = await invokeCli({
		cwd: fixture.projectRoot,
		args: ["runs", "wait", error.runId],
	});
	assert.equal(waited.code, 0, waited.stdout);
	assert.equal(JSON.parse(waited.stdout).run.status, "failed");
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
if (process.argv.includes("execute-run") && existsSync(${JSON.stringify(failureFlag)})) throw new Error("injected resume startup failure");
export default [workflow({ name: "probe", entrypoint: { instructions: "Exercise resume initialization." }, args: Type.Object({ approved: Type.Boolean() }), gate: { enabled: true, fields: ["approved"] }, execute: ({ args, run }) => run.complete({ data: args }) })];
`,
	);
	const invoke = (args: string[], input?: unknown) =>
		invokeCli({ cwd: fixture.projectRoot, args, input });
	const started = await invoke(["runs", "start", "probe"], {
		args: { approved: false },
	});
	assert.equal(started.code, 0, started.stdout);
	const runId = JSON.parse(started.stdout).run.id;
	assert.equal(
		JSON.parse((await invoke(["runs", "wait", runId])).stdout).run.status,
		"interrupted",
	);
	await writeFile(failureFlag, "fail");
	const resumed = await invoke(["runs", "resume", runId], {
		args: { approved: true },
	});
	assert.equal(resumed.code, 1, resumed.stdout);
	const error = JSON.parse(resumed.stdout).error;
	assert.equal(error.code, "EXECUTOR_STARTUP_FAILED");
	assert.match(
		await readFile(error.diagnosticsPath, "utf8"),
		/injected resume startup failure/,
	);
	const interrupted = JSON.parse(
		(await invoke(["runs", "wait", runId])).stdout,
	).run;
	assert.equal(interrupted.status, "interrupted");
	assert.equal(interrupted.interruption.args.approved, false);
	await rm(failureFlag);
	const repaired = await invoke(["runs", "resume", runId], {
		args: { approved: true },
	});
	assert.equal(repaired.code, 0, repaired.stdout);
	const completed = JSON.parse(
		(await invoke(["runs", "wait", runId])).stdout,
	).run;
	assert.equal(completed.status, "completed");
	assert.equal(completed.outcome.metadata.data.approved, true);
	const runRoot = JSON.parse(started.stdout).run.path;
	await writeRunLaunchRequest(runRoot, {
		...fixture.request,
		id: runId,
		args: { approved: false },
	});
	const checkpoints = JSON.parse(
		(await invoke(["runs", "checkpoints", runId])).stdout,
	).checkpoints;
	const rolledBack = await invoke([
		"runs",
		"rollback",
		runId,
		checkpoints[0].id,
	]);
	assert.equal(rolledBack.code, 0, rolledBack.stdout);
	await assert.rejects(readFile(join(runRoot, "launch-request.json")), {
		code: "ENOENT",
	});
	assert.equal((await invoke(["runs", "resume", runId])).code, 0);
	assert.equal(
		JSON.parse((await invoke(["runs", "wait", runId])).stdout).run.status,
		"interrupted",
	);
	assert.match(
		await readFile(error.diagnosticsPath, "utf8"),
		/injected resume startup failure/,
	);
});
