import { mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type {
	NornRunHealth,
	NornRunStatus,
	NornRunOutcomeMetadata,
	NornRunInfo,
	NornRunInterruption,
	NornRunOutcomeInfo,
	NornRunFailureInfo,
} from "@vimhead.dev/norn";
import { isNodeError } from "@vimhead.dev/norn-core/errors";
import {
	readRunLaunchRequest,
	readOptionalRunLaunchRequest,
	type NornRunResumeRequest,
	readOptionalRunResumeRequest,
	RESUME_START_GRACE_MS,
} from "./launch-request.ts";
import { getRunLeaseHealth } from "./run-lease.ts";
import {
	EXECUTOR_START_TIMEOUT_MS,
	NornExecutorStartup,
} from "./executor-startup.ts";
import { writeJsonAtomically } from "@vimhead.dev/norn-core/atomic-files";
import {
	createRunFileCoordinator,
	type NornFileCoordinator,
} from "./file-coordinator.ts";
import { runCurrentRoot } from "./run-store.ts";
import { jsonValueSchema } from "@vimhead.dev/norn/schema";
import { Value } from "typebox/value";

export const RUN_STATE_FILE_NAME = "run-state.json";
const LEGACY_RUN_STATE_FILE_NAME = "runtime-state.json";

export function mergeInterruptedWorkflowArgs(
	currentArgs: unknown,
	args: unknown,
	fields: readonly string[] | undefined,
): unknown {
	if (!isRecord(currentArgs) || !isRecord(args)) return args;
	if (fields) {
		const unsupportedFields = Object.keys(args).filter(
			(field) => !fields.includes(field),
		);
		if (unsupportedFields.length > 0)
			throw new Error(
				`Interrupted workflow args cannot update non-gate fields: ${unsupportedFields.join(", ")}`,
			);
	}
	return { ...currentArgs, ...args };
}
const RUN_STATE_VERSION = 2;

type NornRunWorkflowStep = {
	readonly workflowId: string;
	readonly args: unknown;
	readonly cwd: string;
	readonly env: Record<string, string>;
	readonly interruption?: RuntimeInterruption;
};

type RuntimeInterruption = {
	readonly status: "pending" | "satisfied";
	readonly description?: string;
	readonly fields?: readonly string[];
};

type NornRunWorkflowCompletion = {
	readonly workflowId: string;
	readonly completedAt: string;
	readonly outcome:
		| { readonly type: "next"; readonly workflowId: string }
		| { readonly type: "complete" }
		| { readonly type: "fail" };
};

type NornRunWorkflowFailure = {
	readonly workflowId: string;
	readonly error: string;
	readonly metadata?: NornRunOutcomeMetadata;
	readonly failedAt: string;
};

type NornRunWorkflowOutcome = {
	readonly workflowId: string;
	readonly completedAt: string;
	readonly status: "completed" | "failed";
	readonly metadata?: NornRunOutcomeMetadata;
};

export type NornRunState = {
	readonly version: 1 | typeof RUN_STATE_VERSION;
	readonly projectRoot?: string;
	readonly id: string;
	readonly name: string;
	readonly entrypointWorkflowId: string;
	readonly workspace: string;
	readonly configOverride?: unknown;
	readonly status: NornRunStatus;
	readonly current: NornRunWorkflowStep | null;
	readonly lastCompleted: NornRunWorkflowCompletion | null;
	readonly outcome: NornRunWorkflowOutcome | null;
	readonly failed: NornRunWorkflowFailure | null;
	readonly startedAt: string;
	readonly updatedAt: string;
};

type CreateNornRunStateInput = {
	readonly projectRoot: string;
	readonly id: string;
	readonly name: string;
	readonly entrypointWorkflowId: string;
	readonly workspace: string;
	readonly configOverride?: unknown;
	readonly current: NornRunWorkflowStep;
	readonly startedAt: string;
};

export class NornRunStateStore {
	private readonly path: string;
	private state: NornRunState;
	private readonly files: NornFileCoordinator;

	private constructor(input: {
		readonly path: string;
		readonly state: NornRunState;
		readonly files: NornFileCoordinator;
	}) {
		this.path = input.path;
		this.state = input.state;
		this.files = input.files;
	}

	static async create(
		runRoot: string,
		input: CreateNornRunStateInput,
	): Promise<NornRunStateStore> {
		const now = input.startedAt;
		const state: NornRunState = {
			version: RUN_STATE_VERSION,
			id: input.id,
			name: input.name,
			entrypointWorkflowId: input.entrypointWorkflowId,
			projectRoot: resolve(input.projectRoot),
			workspace: resolve(input.workspace),
			configOverride: input.configOverride,
			status: "running",
			current: input.current,
			lastCompleted: null,
			outcome: null,
			failed: null,
			startedAt: now,
			updatedAt: now,
		};
		const store = new NornRunStateStore({
			path: join(runCurrentRoot(runRoot), RUN_STATE_FILE_NAME),
			state,
			files: createRunFileCoordinator(runRoot),
		});
		await store.write();
		return store;
	}

	static async load(runRoot: string): Promise<NornRunStateStore> {
		const currentRoot = runCurrentRoot(runRoot);
		const files = createRunFileCoordinator(runRoot);
		const state = await files.withExclusiveLock(
			join(currentRoot, RUN_STATE_FILE_NAME),
			async (path) =>
				parseNornRunState(
					await readRunStateFile({
						path,
						legacyPath: join(currentRoot, LEGACY_RUN_STATE_FILE_NAME),
					}),
					"execute",
				),
		);
		return new NornRunStateStore({
			path: join(currentRoot, RUN_STATE_FILE_NAME),
			state,
			files,
		});
	}

	currentState(): NornRunState {
		return this.state;
	}

	async startStep(step: NornRunWorkflowStep): Promise<void> {
		await this.update({
			status: "running",
			current: step,
			outcome: null,
			failed: null,
		});
	}

	async completeWithNext(
		completedWorkflowId: string,
		next: NornRunWorkflowStep,
	): Promise<void> {
		await this.update({
			status: "running",
			current: next,
			lastCompleted: {
				workflowId: completedWorkflowId,
				completedAt: new Date().toISOString(),
				outcome: { type: "next", workflowId: next.workflowId },
			},
			outcome: null,
			failed: null,
		});
	}

	async completeRun(
		workflowId: string,
		metadata: NornRunOutcomeMetadata | undefined,
	): Promise<void> {
		const completedAt = new Date().toISOString();
		await this.update({
			status: "completed",
			current: null,
			lastCompleted: { workflowId, completedAt, outcome: { type: "complete" } },
			outcome: { workflowId, completedAt, status: "completed", metadata },
			failed: null,
		});
	}

	async failRun(
		workflowId: string,
		metadata: NornRunOutcomeMetadata & { readonly summary: string },
	): Promise<void> {
		const failedAt = new Date().toISOString();
		await this.update({
			status: "failed",
			current: null,
			lastCompleted: {
				workflowId,
				completedAt: failedAt,
				outcome: { type: "fail" },
			},
			outcome: {
				workflowId,
				completedAt: failedAt,
				status: "failed",
				metadata,
			},
			failed: { workflowId, error: metadata.summary, metadata, failedAt },
		});
	}

	async interruptCurrent(
		args: unknown,
		interruption: {
			readonly description: string;
			readonly fields?: readonly string[];
		},
	): Promise<void> {
		if (!this.state.current)
			throw new Error("Cannot interrupt run without current step");
		await this.update({
			status: "interrupted",
			current: {
				...this.state.current,
				args,
				interruption: { status: "pending", ...interruption },
			},
			outcome: null,
			failed: null,
		});
	}

	async prepareForResumeAfterRollback(): Promise<void> {
		if (!this.state.current)
			throw new Error("Cannot resume a checkpoint without a current step");
		if (this.state.status === "interrupted") return;
		if (this.state.status !== "running")
			throw new Error(
				`Cannot resume checkpoint with ${this.state.status} status`,
			);
		await this.update({ status: "pendingResume", outcome: null, failed: null });
	}

	async stopCurrent(): Promise<void> {
		if (!this.state.current)
			throw new Error("Cannot stop run without current step");
		await this.update({ status: "stopped", outcome: null, failed: null });
	}

	async replaceCurrentArgs(args: unknown): Promise<void> {
		if (!this.state.current)
			throw new Error("Cannot resume run without current step");
		await this.update({
			status: "running",
			current: {
				...this.state.current,
				args,
				interruption: {
					...this.state.current.interruption,
					status: "satisfied",
				},
			},
			outcome: null,
			failed: null,
		});
	}

	async failCurrent(
		errorOrMetadata:
			string | (NornRunOutcomeMetadata & { readonly summary: string }),
	): Promise<void> {
		if (!this.state.current)
			throw new Error("Cannot fail run without current step");
		const failedAt = new Date().toISOString();
		const metadata =
			typeof errorOrMetadata === "string"
				? { summary: errorOrMetadata }
				: errorOrMetadata;
		await this.update({
			status: "failed",
			outcome: {
				workflowId: this.state.current.workflowId,
				completedAt: failedAt,
				status: "failed",
				metadata,
			},
			failed: {
				workflowId: this.state.current.workflowId,
				error: metadata.summary,
				metadata,
				failedAt,
			},
		});
	}

	private async update(patch: Partial<NornRunState>): Promise<void> {
		await this.files.withExclusiveLock(this.path, async (path) => {
			const current = parseNornRunState(
				await readRunStateFile({
					path,
					legacyPath: join(dirname(this.path), LEGACY_RUN_STATE_FILE_NAME),
				}),
				"execute",
			);
			const next = {
				...current,
				...patch,
				updatedAt: new Date().toISOString(),
			};
			if (next.current?.args !== undefined)
				Value.Assert(jsonValueSchema, next.current.args);
			await writeJsonAtomically(path, next);
			this.state = next;
		});
	}

	private async write(): Promise<void> {
		if (this.state.current?.args !== undefined)
			Value.Assert(jsonValueSchema, this.state.current.args);
		await mkdir(dirname(this.path), { recursive: true });
		await this.files.withExclusiveLock(this.path, (path) =>
			writeJsonAtomically(path, this.state),
		);
	}
}

export async function listRuns(sessionCwd: string): Promise<NornRunInfo[]> {
	const runsRoot = join(sessionCwd, ".norn", "runs");
	let entries;
	try {
		entries = await readdir(runsRoot, { withFileTypes: true });
	} catch (error) {
		if (isNodeError(error) && error.code === "ENOENT") return [];
		throw error;
	}

	const runs = await Promise.all(
		entries
			.filter((entry) => entry.isDirectory())
			.map((entry) => readNornRunInfo(resolve(runsRoot, entry.name))),
	);
	return runs
		.filter((run): run is NornRunInfo => run !== undefined)
		.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export async function getRunInfo(runRoot: string): Promise<NornRunInfo> {
	try {
		// Read the request first so a completed handoff cannot revive an old interruption.
		const pendingResume = await readOptionalRunResumeRequest(runRoot).then(
			(request) => ({ status: "fulfilled" as const, request }),
			(error: unknown) => ({ status: "rejected" as const, error }),
		);
		const state = parseNornRunState(
			await readRunStateJson(runCurrentRoot(runRoot)),
			"inspect",
		);
		if (
			state.version === RUN_STATE_VERSION &&
			pendingResume.status === "rejected"
		)
			throw pendingResume.error;
		const resumeRequest =
			state.version === RUN_STATE_VERSION &&
			pendingResume.status === "fulfilled"
				? pendingResume.request
				: undefined;
		const launchRequest =
			state.status === "running"
				? await readOptionalRunLaunchRequest(runRoot)
				: undefined;
		const startup = launchRequest
			? await new NornExecutorStartup({
					runRoot,
					request: launchRequest,
				}).readResult()
			: undefined;
		const startupFailure =
			startup?.status === "failed"
				? {
						workflowId: state.entrypointWorkflowId,
						error: startup.error,
						failedAt: startup.at,
					}
				: undefined;
		const isStartupOverdue =
			startup?.status === "starting" &&
			Date.now() - Date.parse(startup.at) >= EXECUTOR_START_TIMEOUT_MS;
		return {
			version: state.version,
			id: state.id,
			name: state.name,
			path: runRoot,
			paths: {
				project: state.projectRoot ?? resolve(runRoot, "../../.."),
				workspace: state.workspace,
			},
			entrypointWorkflowId: state.entrypointWorkflowId,
			currentWorkflowId: state.current?.workflowId,
			status: startupFailure
				? "failed"
				: resumeRequest
					? "running"
					: state.status,
			health:
				startupFailure || isStartupOverdue
					? "unhealthy"
					: resumeRequest
						? await getPendingResumeHealth(runRoot, resumeRequest)
						: await runHealth(runRoot, state.status),
			interruption: resumeRequest ? undefined : runInterruption(state),
			outcome: runOutcome(state),
			failed: startupFailure ?? runFailure(state),
			startedAt: state.startedAt,
			updatedAt: startupFailure?.failedAt ?? state.updatedAt,
		};
	} catch (error) {
		if (!isNodeError(error) || error.code !== "ENOENT") throw error;
		return getLaunchedRunInfo(runRoot);
	}
}

export async function resolveRunRoot(
	sessionCwd: string,
	run: string,
): Promise<string> {
	for (const candidate of runRootCandidates(sessionCwd, run)) {
		try {
			if (await readNornRunInfo(candidate)) return candidate;
		} catch (error) {
			if (
				!isNodeError(error) &&
				(!(error instanceof Error) || !error.message.includes("run state"))
			)
				throw error;
		}
	}

	const runs = await listRuns(sessionCwd);
	const match = runs.find(
		(entry) =>
			entry.id === run ||
			entry.name === run ||
			entry.path === run ||
			entry.path.endsWith(`/${run}`),
	);
	if (!match) throw new Error(`Unknown run: ${run}`);
	return match.path;
}

function runRootCandidates(sessionCwd: string, run: string): string[] {
	const candidates = [isAbsolute(run) ? run : resolve(sessionCwd, run)];
	if (!isAbsolute(run))
		candidates.push(resolve(sessionCwd, ".norn", "runs", run));
	return Array.from(new Set(candidates));
}

async function getPendingResumeHealth(
	runRoot: string,
	request: NornRunResumeRequest,
): Promise<NornRunHealth> {
	const startup = await new NornExecutorStartup({
		runRoot,
		request,
	}).readResult();
	if (
		startup?.status === "failed" ||
		(startup?.status === "starting" &&
			Date.now() - Date.parse(startup.at) >= EXECUTOR_START_TIMEOUT_MS)
	)
		return "unhealthy";
	const health = await getRunLeaseHealth(runRoot);
	return health === "healthy" ||
		Date.now() - Date.parse(request.createdAt) < RESUME_START_GRACE_MS
		? "healthy"
		: "unhealthy";
}

async function runHealth(
	runRoot: string,
	status: NornRunStatus,
): Promise<NornRunHealth> {
	if (status !== "running") return "healthy";
	return getRunLeaseHealth(runRoot);
}

async function readNornRunInfo(
	runRoot: string,
): Promise<NornRunInfo | undefined> {
	try {
		return await getRunInfo(runRoot);
	} catch (error) {
		if (isNodeError(error) && error.code === "ENOENT") return undefined;
		throw error;
	}
}

async function getLaunchedRunInfo(runRoot: string): Promise<NornRunInfo> {
	const launchRequest = await readRunLaunchRequest(runRoot);
	const startup = await new NornExecutorStartup({
		runRoot,
		request: launchRequest,
	}).readResult();
	const failure =
		startup?.status === "failed"
			? {
					workflowId: launchRequest.workflowId,
					error: startup.error,
					failedAt: startup.at,
				}
			: undefined;
	return {
		version: launchRequest.version,
		id: launchRequest.id,
		name: launchRequest.name,
		path: runRoot,
		paths: {
			project: resolve(runRoot, "../../.."),
			workspace: join(runCurrentRoot(resolve(runRoot)), "workspace"),
		},
		entrypointWorkflowId: launchRequest.workflowId,
		currentWorkflowId: launchRequest.workflowId,
		status: failure ? "failed" : "running",
		health:
			failure ||
			Date.now() - Date.parse(launchRequest.createdAt) >=
				EXECUTOR_START_TIMEOUT_MS
				? "unhealthy"
				: "healthy",
		failed: failure,
		startedAt: launchRequest.createdAt,
		updatedAt: failure?.failedAt ?? launchRequest.createdAt,
	};
}

async function readRunStateJson(currentRoot: string): Promise<unknown> {
	return readRunStateFile({
		path: join(currentRoot, RUN_STATE_FILE_NAME),
		legacyPath: join(currentRoot, LEGACY_RUN_STATE_FILE_NAME),
	});
}

async function readRunStateFile(input: {
	readonly path: string;
	readonly legacyPath: string;
}): Promise<unknown> {
	try {
		return JSON.parse(await readFile(input.path, "utf8"));
	} catch (error) {
		if (!isNodeError(error) || error.code !== "ENOENT") throw error;
		return JSON.parse(await readFile(input.legacyPath, "utf8"));
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function assertRunVersion(version: unknown): void {
	if (version !== RUN_STATE_VERSION)
		throw new Error(
			`Incompatible saved run state version ${String(version)}; this alpha requires version ${RUN_STATE_VERSION}. Use the original Norn version to resume this run, or start a new run. Saved files have not been migrated.`,
		);
}

function parseNornRunState(
	value: unknown,
	mode: "execute" | "inspect",
): NornRunState {
	if (!value || typeof value !== "object") throw new Error("Invalid run state");
	const state = value as Partial<NornRunState> & { rootWorkflowId?: unknown };
	if (mode === "execute" || state.version !== 1)
		assertRunVersion(state.version);
	if (typeof state.id !== "string" || state.id.length === 0)
		throw new Error("Invalid run state id");
	const normalizedState = state as {
		name?: string;
		entrypointWorkflowId?: unknown;
		rootWorkflowId?: unknown;
	};
	if (
		typeof normalizedState.name !== "string" ||
		normalizedState.name.length === 0
	)
		normalizedState.name = state.id;
	if (
		typeof normalizedState.entrypointWorkflowId !== "string" &&
		typeof normalizedState.rootWorkflowId === "string"
	)
		normalizedState.entrypointWorkflowId = normalizedState.rootWorkflowId;
	if (
		typeof state.entrypointWorkflowId !== "string" ||
		state.entrypointWorkflowId.length === 0
	)
		throw new Error("Invalid run state entrypoint workflow id");
	if (typeof state.workspace !== "string" || state.workspace.length === 0)
		throw new Error("Invalid run state workspace");
	if (
		state.status !== "running" &&
		state.status !== "interrupted" &&
		state.status !== "stopped" &&
		state.status !== "pendingResume" &&
		state.status !== "completed" &&
		state.status !== "failed"
	)
		throw new Error("Invalid run state status");
	if (state.status === "interrupted") assertInterruptedNornRunState(state);
	if (state.status === "stopped" || state.status === "pendingResume")
		assertResumableNornRunState(state);
	if (
		typeof state.startedAt !== "string" ||
		typeof state.updatedAt !== "string"
	)
		throw new Error("Invalid run state timestamps");
	return state as NornRunState;
}

function assertInterruptedNornRunState(state: Partial<NornRunState>): void {
	if (!state.current) throw new Error("Invalid interrupted run current step");
	const interruption = state.current.interruption;
	if (!interruption || interruption.status !== "pending")
		throw new Error("Invalid run interruption");
	if (
		typeof interruption.description !== "string" ||
		interruption.description.length === 0
	)
		throw new Error("Invalid run interruption description");
}

function assertResumableNornRunState(state: Partial<NornRunState>): void {
	if (!state.current) throw new Error("Invalid resumable run current step");
}

function runInterruption(state: NornRunState): NornRunInterruption | undefined {
	if (state.status !== "interrupted" || !state.current?.interruption)
		return undefined;
	return {
		workflowId: state.current.workflowId,
		args:
			state.version === 1
				? (state.current as { readonly params?: unknown }).params
				: state.current.args,
		description: state.current.interruption.description ?? "",
		fields: state.current.interruption.fields,
	};
}

function runOutcome(state: NornRunState): NornRunOutcomeInfo | undefined {
	return state.outcome ?? undefined;
}

function runFailure(state: NornRunState): NornRunFailureInfo | undefined {
	return state.failed ?? undefined;
}
