import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Value } from "typebox/value";
import type {
	DeletedNornRunInfo,
	NornRunInfo,
	NornRunPruneOptions,
} from "./index.ts";
import { isNodeError } from "@vimhead.dev/norn-core/errors";
import {
	NornDetachedExecutor,
	type NornExecutorArgv,
} from "./internal/detached-executor.ts";
import {
	EXECUTOR_START_TIMEOUT_MS,
	NornExecutorStartup,
} from "./internal/executor-startup.ts";
import { NornEngine } from "./internal/engine.ts";
import { resolveNornAgentDirectory } from "./internal/agent-directory.ts";
import {
	errorMessage,
	NornProjectLoadError,
	NornRunStoppedError,
} from "./internal/errors.ts";
import {
	clearRunResumeRequest,
	readOptionalRunLaunchRequest,
	readRunResumeRequest,
	writeRunLaunchRequest,
	writeRunResumeRequest,
	type NornRunLaunchRequest,
	type NornRunResumeRequest,
} from "./internal/launch-request.ts";
import { readRunMetrics } from "./internal/metrics.ts";
import {
	getRunLeaseHealth,
	getRunLeaseOwner,
	NornRunLease,
} from "./internal/run-lease.ts";
import { generateRunName } from "./internal/run-names.ts";
import { NornRunPruner } from "./internal/run-pruning.ts";
import {
	assertRunVersion,
	getRunInfo,
	listRuns,
	mergeInterruptedWorkflowArgs,
	resolveRunRoot,
} from "./internal/run-state.ts";
import { NornRunStore } from "./internal/run-store.ts";
import { prepareRunWorkerDirectory } from "./internal/worker-directory.ts";

import {
	registerApplication,
	type NornApplication,
} from "./internal/application.ts";
export type { NornApplication } from "./internal/application.ts";

const RUN_WAIT_INTERVAL_MS = 1000;

export async function runApplication(
	application: NornApplication,
	main: (runtime: NornRuntime) => void | Promise<void>,
): Promise<void> {
	const runId = process.env.NORN_INTERNAL_RUN_ID;
	const expected = process.env.NORN_INTERNAL_REGISTRATION;
	delete process.env.NORN_INTERNAL_RUN_ID;
	delete process.env.NORN_INTERNAL_REGISTRATION;
	const { runtime, executeRun } = createRuntime(application);
	if (runId) return executeRun(runId, expected);
	await main(runtime);
}

export type NornRuntime = ReturnType<typeof createRuntime>["runtime"];

function createRuntime(application: NornApplication) {
	const { registry, inspection, cwd, runsRoot, fingerprint } =
		registerApplication(application);
	const invocation: NornExecutorArgv = [
		process.execPath,
		...process.execArgv,
		...process.argv.slice(1),
	];
	const executor = new NornDetachedExecutor({
		invocation,
		registration: fingerprint,
		startupTimeoutMs: EXECUTOR_START_TIMEOUT_MS,
	});
	function assertReady() {
		if (!inspection.isComplete) throw new NornProjectLoadError(inspection);
	}
	function resolveRun(run: string) {
		return resolveRunRoot(runsRoot, run);
	}
	function list() {
		return listRuns(runsRoot);
	}
	async function startRun({
		workflowId,
		args,
		configOverride,
	}: {
		readonly workflowId: string;
		readonly args: unknown;
		readonly configOverride?: Record<string, unknown>;
	}): Promise<NornRunInfo> {
		assertReady();
		const workflow = registry.workflowById(workflowId);
		if (!workflow || !workflow.entrypoint)
			throw new Error(`Unknown workflow entrypoint: ${workflowId}`);
		Value.Decode(workflow.args, args);
		const id = randomUUID();
		const name = generateRunName(
			new Set((await list()).map((run) => run.name)),
		);
		const runRoot = join(runsRoot, id);
		await mkdir(runRoot, { recursive: true });
		const createdAt = new Date().toISOString();
		const request: NornRunLaunchRequest = {
			version: 2,
			type: "run",
			projectRoot: cwd,
			id,
			name,
			workflowId,
			args,
			configOverride,
			createdAt,
		};
		await writeRunLaunchRequest(runRoot, request);
		await executor.start({ projectRoot: cwd, runRoot, request });
		return getRunInfo(runRoot);
	}

	async function resumeRun({
		run,
		args: patch,
	}: {
		readonly run: string;
		readonly args?: unknown;
	}): Promise<NornRunInfo> {
		assertReady();
		const runRoot = await resolveRun(run);
		const lease = await NornRunLease.acquire(runRoot);
		let request: NornRunResumeRequest;
		try {
			const runInfo = await getRunInfo(runRoot);
			assertRunVersion(runInfo.version);
			const args = await parseResumeArgs(runInfo, patch);
			request = {
				version: 2,
				type: "resume",
				id: runInfo.id,
				requestId: randomUUID(),
				args,
				createdAt: new Date().toISOString(),
			};
			await writeRunResumeRequest(runRoot, request);
		} finally {
			await lease.release();
		}
		try {
			await executor.start({ projectRoot: cwd, runRoot, request });
		} catch (error) {
			await removeResumeRequest({ runRoot, request });
			throw error;
		}
		return getRunInfo(runRoot);
	}

	async function parseResumeArgs(
		runInfo: NornRunInfo,
		args: unknown,
	): Promise<unknown> {
		if (runInfo.status === "interrupted") {
			if (args === undefined)
				throw new Error(
					`Interrupted workflow resume requires args: ${runInfo.name}`,
				);
			if (!runInfo.currentWorkflowId)
				throw new Error(`Run has no current workflow: ${runInfo.name}`);

			const workflow = registry.workflowById(runInfo.currentWorkflowId);
			if (!workflow)
				throw new Error(
					`Unknown workflow for resumed run: ${runInfo.currentWorkflowId}`,
				);
			Value.Decode(
				workflow.args,
				mergeInterruptedWorkflowArgs(
					runInfo.interruption?.args,
					args,
					runInfo.interruption?.fields,
				),
			);
			return args;
		}
		if (runInfo.status === "pendingResume") {
			if (args !== undefined)
				throw new Error(
					`Pending-resume workflows do not accept args: ${runInfo.name}`,
				);
			return undefined;
		}
		throw new Error(`Run must be rolled back before resuming: ${runInfo.name}`);
	}

	async function waitRun({
		run,
		signal,
		onProgress,
	}: {
		run: string;
		signal?: AbortSignal;
		onProgress?: (progress: number) => Promise<void>;
	}): Promise<NornRunInfo> {
		let runRoot: string | undefined;
		let polls = 0;
		while (true) {
			signal?.throwIfAborted();
			runRoot ??= await resolveRun(run);
			try {
				const runInfo = await getRunInfo(runRoot);
				if (runInfo.status === "running") {
					if (runInfo.health === "unhealthy") return runInfo;
				} else if ((await getRunLeaseHealth(runRoot)) !== "healthy")
					return runInfo;
			} catch (error) {
				if (!isNodeError(error) || error.code !== "ENOENT") throw error;
			}
			await onProgress?.(++polls);
			await delay(RUN_WAIT_INTERVAL_MS, undefined, { signal });
		}
	}

	async function executeRun(
		runId: string,
		expected: string | undefined,
	): Promise<void> {
		if (!/^[a-zA-Z0-9_-]+$/.test(runId))
			throw new Error("Invalid executor run ID");
		const abortController = new AbortController();
		process.once("SIGTERM", () =>
			abortController.abort(new NornRunStoppedError()),
		);
		process.once("SIGINT", () =>
			abortController.abort(new NornRunStoppedError()),
		);

		const runRoot = join(runsRoot, runId);
		const request =
			(await readOptionalRunLaunchRequest(runRoot)) ??
			(await readRunResumeRequest(runRoot));
		const startup = new NornExecutorStartup({ runRoot, request });
		let isExecutorReady = false;
		try {
			assertReady();
			if (expected !== fingerprint)
				throw new Error(
					"Application registration changed; restart the application before launching a run.",
				);
			if (
				request.id !== runId ||
				(request.type === "run" && request.projectRoot !== cwd)
			)
				throw new Error("Unexpected executor request identity");
			const agentDir = resolveNornAgentDirectory({
				home: homedir(),
				environment: process.env,
			});
			process.chdir(await prepareRunWorkerDirectory(runRoot));

			const engine = new NornEngine({
				cwd,
				runsRoot,
				agentDir,
				signal: abortController.signal,
				gateMode: "pause",
				registry,
				onExecutorReady: async () => {
					await startup.acknowledge();
					isExecutorReady = true;
				},
			});

			if (request.type === "run") {
				const workflow = registry.workflowById(request.workflowId);
				if (!workflow?.entrypoint)
					throw new Error(`Unknown workflow: ${request.workflowId}`);
				Value.Decode(workflow.args, request.args);
				await engine.runWorkflow(workflow, request.args, {
					id: request.id,
					name: request.name,
					configOverride: request.configOverride,
				});
			} else {
				await engine.resumeRequestedWorkflow({ runRoot, request });
			}
		} catch (error) {
			if (!isExecutorReady) await startup.fail(errorMessage(error));
			throw error;
		} finally {
			if (request.type === "run") {
				if (isExecutorReady)
					await rm(join(runRoot, "launch-request.json"), { force: true });
			} else await removeResumeRequest({ runRoot, request });
		}
	}

	async function rollbackRun({
		run,
		checkpointId,
	}: {
		run: string;
		checkpointId: string;
	}): Promise<NornRunInfo> {
		const runRoot = await resolveRun(run);
		const engine = new NornEngine({
			cwd,
			runsRoot,
			gateMode: "pause",
		});
		return engine.rollbackRun(runRoot, checkpointId);
	}

	async function inspectRun(run: string): Promise<NornRunInfo> {
		return getRunInfo(await resolveRun(run));
	}

	async function signalRun(
		run: string,
		signal: "SIGTERM" | "SIGKILL",
	): Promise<NornRunInfo> {
		const runRoot = await resolveRun(run);
		await terminateRun(runRoot, signal);
		return getRunInfo(runRoot);
	}

	async function deleteRun(run: string): Promise<DeletedNornRunInfo> {
		const runRoot = await resolveRun(run);
		const runInfo = await getRunInfo(runRoot);
		if (runInfo.status === "running")
			throw new Error(`Stop run before deleting it: ${runInfo.name}`);
		await rm(runRoot, { recursive: true, force: true });
		return { id: runInfo.id, name: runInfo.name, path: runInfo.path };
	}

	async function listCheckpoints(run: string) {
		const store = await NornRunStore.open(await resolveRun(run));
		return store.listCheckpoints();
	}

	async function runMetrics(run: string) {
		return readRunMetrics(await resolveRun(run));
	}

	async function pruneRuns(options: NornRunPruneOptions) {
		return new NornRunPruner({
			runsRoot,
			options,
			now: new Date(),
		}).prune();
	}

	async function readRunEvents(
		run: string,
	): Promise<readonly Record<string, unknown>[]> {
		const runRoot = await resolveRun(run);
		try {
			const manifest = JSON.parse(
				await readFile(join(runRoot, "current", "manifest.json"), "utf8"),
			) as { events?: readonly Record<string, unknown>[] };
			return manifest.events ?? [];
		} catch (error) {
			if (isNodeError(error) && error.code === "ENOENT") return [];
			throw error;
		}
	}

	return {
		executeRun,
		runtime: {
			inspection,
			listRuns: list,
			startRun,
			resumeRun,
			waitRun,
			rollbackRun,
			inspectRun,
			signalRun,
			deleteRun,
			listCheckpoints,
			runMetrics,
			pruneRuns,
			readRunEvents,
		},
	};
}
async function removeResumeRequest(input: {
	readonly runRoot: string;
	readonly request: NornRunResumeRequest;
}): Promise<void> {
	const lease = await NornRunLease.acquire(input.runRoot);
	try {
		await clearRunResumeRequest({ ...input, lease });
	} finally {
		await lease.release();
	}
}

async function terminateRun(
	runRoot: string,
	signal: NodeJS.Signals,
): Promise<void> {
	const owner = await getRunLeaseOwner(runRoot);
	if (!owner) return;
	sendSignal(owner.processGroupId, owner.pid, signal);
	await delay(signal === "SIGKILL" ? 250 : 1000);
}

function sendSignal(
	processGroupId: number,
	pid: number,
	signal: NodeJS.Signals,
): void {
	try {
		if (processGroupId > 0 && process.platform !== "win32") {
			process.kill(-processGroupId, signal);
			return;
		}
	} catch (error) {
		if (!isIgnorableSignalError(error)) throw error;
	}
	try {
		process.kill(pid, signal);
	} catch (error) {
		if (!isIgnorableSignalError(error)) throw error;
	}
}

function isIgnorableSignalError(error: unknown): boolean {
	return (
		isNodeError(error) && (error.code === "ESRCH" || error.code === "EPERM")
	);
}
