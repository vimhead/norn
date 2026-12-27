import { prepareApplication } from "../../../../tests/helpers/mcp.ts";
import { spawn } from "node:child_process";

import assert from "node:assert/strict";
import { connectRuntime } from "../../../../tests/helpers/mcp.ts";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "vitest";
import { NornRunStateStore, getRunInfo } from "./run-state.ts";
import {
	writeRunResumeRequest,
	readRunResumeRequest,
	clearRunResumeRequest,
	readOptionalRunResumeRequest,
	type NornRunResumeRequest,
} from "./launch-request.ts";
import { NornRunLease, getRunLeaseOwner } from "./run-lease.ts";

async function createFixture(
	context: TestContext,
	status: "interrupted" | "pendingResume",
) {
	const cwd = await mkdtemp(join(tmpdir(), "norn-request-test-"));
	context.onTestFinished(() => rm(cwd, { recursive: true, force: true }));
	await prepareApplication(cwd, []);
	const runRoot = join(cwd, ".norn/test/runs/requested");
	await mkdir(runRoot, { recursive: true });
	const state = await NornRunStateStore.create(runRoot, {
		projectRoot: cwd,
		id: "requested",
		name: "requested",
		entrypointWorkflowId: "test.step",
		workspace: join(runRoot, "current/workspace"),
		current: { workflowId: "test.step", args: { answer: false }, cwd, env: {} },
		startedAt: new Date().toISOString(),
	});
	if (status === "interrupted")
		await state.interruptCurrent(
			{ answer: false },
			{ description: "Choose", fields: ["answer"] },
		);
	else await state.prepareForResumeAfterRollback();
	const request: NornRunResumeRequest = {
		version: 2,
		type: "resume",
		requestId: "decision",
		id: "requested",
		args: status === "interrupted" ? { answer: true } : undefined,
		createdAt: new Date().toISOString(),
	};
	return { cwd, runRoot, state, request };
}

for (const status of ["interrupted", "pendingResume"] as const) {
	test(
		`queued resume hides old ${status} state and wait observes completion instead`,
		{ timeout: 15000 },
		async (context) => {
			const fixture = await createFixture(context, status);
			await writeRunResumeRequest(fixture.runRoot, fixture.request);
			const queued = await getRunInfo(fixture.runRoot);
			assert.equal(queued.status, "running");
			assert.equal(queued.health, "healthy");
			assert.equal(queued.interruption, undefined);
			const client = await connectRuntime({ cwd: fixture.cwd });
			context.onTestFinished(() => client.close());
			const controller = new AbortController();
			let reportProgress: (value: number) => void;
			const progress = new Promise<number>((resolve) => {
				reportProgress = resolve;
			});
			const waiting = client.callTool(
				{ name: "runs.wait", arguments: { run: "requested" } },
				{
					signal: controller.signal,
					onprogress: (event) => reportProgress(event.progress),
				},
			);
			assert.ok((await progress) > 0);
			controller.abort();
			await assert.rejects(waiting);
			const lease = await NornRunLease.acquire(fixture.runRoot);
			context.onTestFinished(() => lease.release());
			await fixture.state.completeRun("test.step", {
				summary: "resumed work finished",
			});
			await rm(join(fixture.runRoot, "resume-request.json"));
			const resumed = client.callTool(
				{ name: "runs.wait", arguments: { run: "requested" } },
				{ onprogress: () => lease.release() },
			);
			assert.equal(
				((await resumed).structuredContent as { status: string }).status,
				"completed",
			);
			assert.equal(await getRunLeaseOwner(fixture.runRoot), undefined);
		},
	);
}

test("a second resume request cannot overwrite a queued decision", async (context) => {
	const fixture = await createFixture(context, "interrupted");
	await writeRunResumeRequest(fixture.runRoot, fixture.request);
	await assert.rejects(
		writeRunResumeRequest(fixture.runRoot, {
			...fixture.request,
			args: { answer: false },
		}),
		{ code: "EEXIST" },
	);
	assert.deepEqual(
		await readRunResumeRequest(fixture.runRoot),
		fixture.request,
	);
});

test("an abandoned resume request becomes unhealthy instead of waiting forever", async (context) => {
	const fixture = await createFixture(context, "pendingResume");
	await writeRunResumeRequest(fixture.runRoot, {
		...fixture.request,
		createdAt: new Date(Date.now() - 120000).toISOString(),
	});
	const info = await getRunInfo(fixture.runRoot);
	assert.equal(info.status, "running");
	assert.equal(info.health, "unhealthy");
});

test("an old executor cannot clear a replacement request", async (context) => {
	const fixture = await createFixture(context, "interrupted");
	const request = { ...fixture.request, requestId: "replacement" };
	await writeRunResumeRequest(fixture.runRoot, request);
	const lease = await NornRunLease.acquire(fixture.runRoot);
	try {
		await clearRunResumeRequest({
			runRoot: fixture.runRoot,
			request: { ...request, requestId: "old" },
			lease,
		});
		assert.deepEqual(await readRunResumeRequest(fixture.runRoot), request);
		await clearRunResumeRequest({ runRoot: fixture.runRoot, request, lease });
		assert.equal(
			await readOptionalRunResumeRequest(fixture.runRoot),
			undefined,
		);
	} finally {
		await lease.release();
	}
});

test(
	"executor registration mismatches release the queued resume request",
	{ timeout: 10000 },
	async (context) => {
		const fixture = await createFixture(context, "interrupted");
		await writeRunResumeRequest(fixture.runRoot, fixture.request);
		const child = spawn(process.execPath, ["app.ts"], {
			cwd: fixture.cwd,
			env: { ...process.env, NORN_INTERNAL_RUN_ID: "requested" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		context.onTestFinished(() => {
			child.kill("SIGKILL");
		});
		let stderr = "";
		let stdout = "";
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.stdout.on("data", (chunk) => (stdout += chunk));
		const exitCode = await new Promise((resolve, reject) => {
			child.on("error", reject);
			child.on("close", resolve);
		});
		assert.notEqual(exitCode, 0);
		assert.match(stderr || stdout, /registration changed/);
		assert.equal(
			await readOptionalRunResumeRequest(fixture.runRoot),
			undefined,
		);
		assert.equal((await getRunInfo(fixture.runRoot)).status, "interrupted");
	},
);
