import {
	type NornAnyWorkflowDeclaration,
	type NornDispose,
	type NornInterruptedRunResult,
	type NornRunCheckpoint,
	type NornRunInfo,
	type NornRunNext,
	type NornRunResult,
	type NornRunStartOptions,
	type NornWorkflowPaths,
} from "@vimhead.dev/norn";
import { createRunFileCoordinator } from "./file-coordinator.ts";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Value } from "typebox/value";
import { NornAgentResponseCollector } from "./agent-response-tool.ts";
import { errorMessage, NornRunStoppedError } from "./errors.ts";
import {
	clearRunResumeRequest,
	LAUNCH_REQUEST_FILE_NAME,
	matchesRunResumeRequest,
	readOptionalRunResumeRequest,
	RESUME_START_GRACE_MS,
	type NornRunResumeRequest,
} from "./launch-request.ts";
import { NornRunLogs } from "./logs.ts";
import { NornRunLease } from "./run-lease.ts";
import { NornRunLogger } from "./run-log.ts";
import {
	assertRunVersion,
	getRunInfo,
	mergeInterruptedWorkflowArgs,
	NornRunStateStore,
	resolveRunRoot,
	type NornRunState,
} from "./run-state.ts";
import { NornRunStore, runCurrentRoot } from "./run-store.ts";
import { NornExecutionContext } from "./execution-context.ts";
import {
	NornWorkflowRegistry,
	type NornRegisteredWorkflow,
	type NornWorkflowStepResult,
} from "./workflow-registry.ts";

const RUNS_DIR_NAME = ".norn";
const MANIFEST_FILE_NAME = "manifest.json";

export type NornEngineInput = {
	readonly cwd: string;
	readonly agentDir?: string;
	readonly signal?: AbortSignal;
	readonly responseCollector?: NornAgentResponseCollector;
	readonly gateMode?: "auto" | "pause";
	readonly config?: Record<string, unknown>;
	readonly onExecutorReady?: () => Promise<void>;
};

type RunSession = {
	readonly runRoot: string;
	readonly cwd: string;
	readonly execution: NornExecutionContext;
	readonly paths: NornWorkflowPaths;
	readonly state: NornRunStateStore;
	readonly lease: NornRunLease;
	readonly runStore: NornRunStore;
	readonly logger: NornRunLogger;
	readonly activeRun: ActiveRun;
};

type ActiveRun = {
	readonly controller: AbortController;
	readonly finished: Promise<void>;
	readonly finish: () => void;
	readonly dispose: () => void;
};

type WorkflowStep = {
	readonly workflow: NornAnyWorkflowDeclaration;
	readonly args: unknown;
	readonly interruption?: NonNullable<NornRunState["current"]>["interruption"];
};

export class NornEngine {
	private readonly registry = new NornWorkflowRegistry();
	private readonly responseCollector: NornAgentResponseCollector;
	private readonly activeRuns = new Map<string, ActiveRun>();

	constructor(private readonly input: NornEngineInput) {
		this.responseCollector =
			input.responseCollector ?? new NornAgentResponseCollector();
	}

	registerWorkflows(
		workflows: readonly NornAnyWorkflowDeclaration[],
	): NornDispose {
		const disposers: NornDispose[] = [];
		try {
			for (const workflow of workflows)
				disposers.push(
					this.registry.register({
						workflow,
						config: this.input.config ?? {},
						source: undefined,
					}),
				);
		} catch (error) {
			for (const dispose of disposers.reverse()) dispose();
			throw error;
		}
		return () => {
			for (const dispose of disposers) dispose();
		};
	}

	listWorkflows() {
		return this.registry.list();
	}

	visibleWorkflowEntries(): NornRegisteredWorkflow[] {
		return this.registry.launchableEntries();
	}

	async runWorkflow<TWorkflow extends NornAnyWorkflowDeclaration>(
		workflow: TWorkflow,
		args: unknown,
		options: NornRunStartOptions | undefined,
	): Promise<NornRunResult> {
		const session = await this.createRunSession(workflow, args, options);
		const current = session.state.currentState().current;
		if (!current)
			throw new Error("New run is missing its initial workflow step");
		return this.runScheduler(session, toWorkflowStep(workflow, current));
	}

	async listRunCheckpoints(path: string): Promise<NornRunCheckpoint[]> {
		const runRoot = await resolveRunRoot(this.input.cwd, path);
		return (await NornRunStore.open(runRoot)).listCheckpoints();
	}

	async rollbackRun(path: string, checkpointId: string): Promise<NornRunInfo> {
		const runRoot = await resolveRunRoot(this.input.cwd, path);
		assertRunVersion((await getRunInfo(runRoot)).version);
		const lease = await NornRunLease.acquire(runRoot);
		try {
			const pendingRequest = await readOptionalRunResumeRequest(runRoot);
			if (
				pendingRequest &&
				Date.now() - Date.parse(pendingRequest.createdAt) <
					RESUME_START_GRACE_MS
			)
				throw new Error(`Resume request is still pending: ${runRoot}`);
			const runStore = await NornRunStore.open(runRoot);
			await runStore.restoreSnapshot(checkpointId, async (stagedRunRoot) => {
				const state = await NornRunStateStore.load(stagedRunRoot);
				await state.prepareForResumeAfterRollback();
			});
			await rm(join(runRoot, LAUNCH_REQUEST_FILE_NAME), { force: true });
			if (pendingRequest)
				await clearRunResumeRequest({
					runRoot,
					request: pendingRequest,
					lease,
				});
			return getRunInfo(runRoot);
		} finally {
			await lease.release();
		}
	}

	async resumeWorkflow(path: string, args?: unknown): Promise<NornRunResult> {
		return this.resumeWorkflowExecution({
			path,
			args,
			expectedRequest: undefined,
		});
	}

	async resumeRequestedWorkflow(input: {
		readonly runRoot: string;
		readonly request: NornRunResumeRequest;
	}): Promise<NornRunResult> {
		return this.resumeWorkflowExecution({
			path: input.runRoot,
			args: input.request.args,
			expectedRequest: input.request,
		});
	}

	private async resumeWorkflowExecution(input: {
		readonly path: string;
		readonly args: unknown;
		readonly expectedRequest: NornRunResumeRequest | undefined;
	}): Promise<NornRunResult> {
		const { args, expectedRequest } = input;
		const runRoot = await resolveRunRoot(this.input.cwd, input.path);
		const initialStateStore = await NornRunStateStore.load(runRoot);
		const initialState = initialStateStore.currentState();
		if (initialState.status === "interrupted" && args === undefined)
			throw new Error(`Interrupted workflow resume requires args: ${runRoot}`);
		if (initialState.status === "pendingResume" && args !== undefined)
			throw new Error(
				`Pending-resume workflows do not accept args: ${runRoot}`,
			);
		if (
			initialState.status !== "interrupted" &&
			initialState.status !== "pendingResume"
		)
			throw new Error(`Run must be rolled back before resuming: ${runRoot}`);

		const lease = await NornRunLease.acquire(runRoot);
		let isLeaseOwnedByScheduler = false;
		let session: RunSession | undefined;
		try {
			const pendingRequest = await readOptionalRunResumeRequest(runRoot);
			if (
				expectedRequest
					? !matchesRunResumeRequest(pendingRequest, expectedRequest)
					: pendingRequest !== undefined
			)
				throw new Error(
					`Resume request changed or belongs to another executor: ${runRoot}`,
				);
			session = await this.openRunSession(runRoot, lease);
			const state = session.state.currentState();
			const current = state.current;
			if (!current) throw new Error(`Run is not resumable: ${runRoot}`);
			const workflow = this.registry.workflowById(current.workflowId);
			if (!workflow)
				throw new Error(
					`Unknown workflow for resumed run: ${current.workflowId}`,
				);
			if (state.status === "interrupted") {
				const rawArgs = mergeInterruptedWorkflowArgs(
					current.args,
					args,
					current.interruption?.fields,
				);
				Value.Decode(workflow.args, rawArgs);
				await session.state.replaceCurrentArgs(rawArgs);
				await recordRunEvent(session, {
					type: "run.resumed",
					workflowId: workflow.id,
					cwd: session.cwd,
				});
				const resumedCurrent = session.state.currentState().current;
				if (!resumedCurrent)
					throw new Error(`Run is not resumable: ${runRoot}`);
				isLeaseOwnedByScheduler = true;
				return this.runScheduler(
					session,
					toWorkflowStep(workflow, resumedCurrent),
				);
			}
			if (state.status !== "pendingResume")
				throw new Error(`Run must be rolled back before resuming: ${runRoot}`);
			await recordRunEvent(session, {
				type: "run.resumed",
				workflowId: workflow.id,
				cwd: session.cwd,
			});
			isLeaseOwnedByScheduler = true;
			return this.runScheduler(session, toWorkflowStep(workflow, current));
		} finally {
			if (!isLeaseOwnedByScheduler) {
				try {
					await lease.release();
				} finally {
					if (session) this.failActiveRun(runRoot, session.activeRun);
				}
			}
		}
	}

	private async runScheduler(
		session: RunSession,
		initialStep: WorkflowStep,
	): Promise<NornRunResult> {
		let currentStep = initialStep;
		try {
			await this.input.onExecutorReady?.();
			for (let step = 1; step <= 1_000; step++) {
				throwIfRunAborted(session.activeRun);
				if (shouldPauseForGate(currentStep)) {
					const description = await this.registry.describeGate({
						workflow: currentStep.workflow,
						execution: session.execution,
						paths: session.paths,
						args: currentStep.args,
						configOverride: session.state.currentState().configOverride,
					});
					const interruption = {
						description,
						fields: currentStep.workflow.gate?.fields,
					};
					await session.state.interruptCurrent(currentStep.args, interruption);
					await recordRunEvent(session, {
						type: "run.interrupted",
						workflowId: currentStep.workflow.id,
					});
					await commitRunBoundary(
						session,
						`run interrupted: ${currentStep.workflow.id}`,
					);
					return interruptedLaunchResult(
						{
							id: session.execution.run.id,
							name: session.state.currentState().name,
							workspace: session.paths.workspace,
							cwd: session.cwd,
						},
						currentStep.workflow,
						currentStep.args,
						interruption,
					);
				}
				await session.state.startStep(toRunStateStep(currentStep));
				const stepResult = await this.executeWorkflowStep(session, currentStep);
				throwIfRunAborted(session.activeRun);
				if (stepResult.type === "complete") {
					await session.state.completeRun(
						stepResult.workflow.id,
						stepResult.metadata,
					);
					await recordRunEvent(session, {
						type: "run.completed",
						workflowId: stepResult.workflow.id,
						metadata: stepResult.metadata,
					});
					await commitRunBoundary(
						session,
						`run completed: ${stepResult.workflow.id}`,
					);
					return {
						status: "completed",
						id: session.execution.run.id,
						name: session.state.currentState().name,
						workspace: session.paths.workspace,
						cwd: session.cwd,
						workflowId: stepResult.workflow.id,
						metadata: stepResult.metadata,
					};
				}
				if (stepResult.type === "fail") {
					await session.state.failRun(
						stepResult.workflow.id,
						stepResult.metadata,
					);
					await recordRunEvent(session, {
						type: "run.failed",
						workflowId: stepResult.workflow.id,
						metadata: stepResult.metadata,
					});
					return {
						status: "failed",
						id: session.execution.run.id,
						name: session.state.currentState().name,
						workspace: session.paths.workspace,
						cwd: session.cwd,
						workflowId: stepResult.workflow.id,
						metadata: stepResult.metadata,
					};
				}
				const nextStep = this.nextWorkflowStep(stepResult);
				await session.state.completeWithNext(
					currentStep.workflow.id,
					toRunStateStep(nextStep),
				);
				await recordRunEvent(session, {
					type: "run.transitioned",
					fromWorkflowId: currentStep.workflow.id,
					toWorkflowId: nextStep.workflow.id,
				});
				await commitRunBoundary(
					session,
					`transition: ${currentStep.workflow.id} -> ${nextStep.workflow.id}`,
				);
				currentStep = nextStep;
			}
			throw new Error("Run exceeded 1000 scheduler steps");
		} catch (error) {
			if (isRunStopped(session, error)) {
				await session.state.stopCurrent();
				await recordRunEvent(session, {
					type: "run.stopped",
					workflowId: currentStep.workflow.id,
				});
				return {
					status: "stopped",
					id: session.execution.run.id,
					name: session.state.currentState().name,
					workspace: session.paths.workspace,
					cwd: session.cwd,
					workflowId: currentStep.workflow.id,
				};
			}
			await session.state.failCurrent(errorMessage(error));
			await recordRunEvent(session, {
				type: "run.failed",
				workflowId: currentStep.workflow.id,
				error: errorMessage(error),
			});
			throw error;
		} finally {
			await session.lease.release();
			this.finishActiveRun(session.runRoot, session.activeRun);
		}
	}

	private async executeWorkflowStep(
		session: RunSession,
		step: WorkflowStep,
	): Promise<NornWorkflowStepResult> {
		const startedAtMs = Date.now();
		try {
			await assertWorkspaceBoundary(session, session.paths.workspace);
			await recordRunEvent(session, {
				type: "workflow.started",
				workflowId: step.workflow.id,
			});
			const result = await this.registry.execute({
				workflow: step.workflow,
				execution: session.execution,
				paths: session.paths,
				args: step.args,
				configOverride: session.state.currentState().configOverride,
			});
			await assertWorkspaceBoundary(session, session.paths.workspace);
			const durationMs = Date.now() - startedAtMs;
			if (result.type === "complete")
				await recordRunEvent(session, {
					type: "workflow.completed",
					workflowId: result.workflow.id,
					durationMs,
					metadata: result.metadata,
				});
			else if (result.type === "fail")
				await recordRunEvent(session, {
					type: "workflow.failed",
					workflowId: result.workflow.id,
					durationMs,
					metadata: result.metadata,
				});
			else
				await recordRunEvent(session, {
					type: "workflow.transitioned",
					fromWorkflowId: step.workflow.id,
					toWorkflowId: result.workflowId,
					durationMs,
				});
			return result;
		} catch (error) {
			await recordRunEvent(session, {
				type: isRunStopped(session, error)
					? "workflow.stopped"
					: "workflow.failed",
				workflowId: step.workflow.id,
				durationMs: Date.now() - startedAtMs,
				...(isRunStopped(session, error) ? {} : { error: errorMessage(error) }),
			});
			throw error;
		}
	}

	private nextWorkflowStep(next: NornRunNext): WorkflowStep {
		const workflow = this.registry.workflowById(next.workflowId);
		if (!workflow) throw new Error(`Unknown next workflow: ${next.workflowId}`);
		return {
			workflow,
			args: next.args,
			interruption:
				this.input.gateMode === "pause" && workflow.gate
					? { status: "pending" }
					: undefined,
		};
	}

	private async createRunSession<TWorkflow extends NornAnyWorkflowDeclaration>(
		workflow: TWorkflow,
		args: unknown,
		options: NornRunStartOptions | undefined,
	): Promise<RunSession> {
		const id = options?.id ?? randomUUID();
		const name = options?.name ?? id;
		const runRoot = defaultRunRoot(this.input.cwd, id);
		const currentRoot = runCurrentRoot(runRoot);
		const workspace = join(currentRoot, "workspace");
		const paths: NornWorkflowPaths = {
			project: resolve(this.input.cwd),
			workspace: workspace,
		};
		const cwd = process.cwd();
		const startedAt = new Date().toISOString();
		await mkdir(runRoot, { recursive: true });
		const lease = await NornRunLease.acquire(runRoot);
		const activeRun = this.startActiveRun(runRoot);
		try {
			const runStore = await NornRunStore.initialize(runRoot);
			await mkdir(workspace, { recursive: true });
			const logger = new NornRunLogger({
				manifestPath: join(currentRoot, MANIFEST_FILE_NAME),
				files: createRunFileCoordinator(runRoot),
				manifest: {
					id,
					name,
					workflowId: workflow.id,
					runRoot,
					workspace,
					initialCwd: cwd,
					startedAt,
				},
			});
			const execution = await this.buildExecutionContext({
				id,
				currentRoot,
				paths,
				signal: activeRun.controller.signal,
				logger,
			});
			const state = await NornRunStateStore.create(runRoot, {
				projectRoot: paths.project,
				id,
				name,
				entrypointWorkflowId: workflow.id,
				workspace,
				configOverride: options?.configOverride,
				current: {
					workflowId: workflow.id,
					args,
					cwd,
					env: {},
					interruption:
						this.input.gateMode === "pause" && workflow.gate
							? { status: "pending" }
							: undefined,
				},
				startedAt,
			});
			const session = {
				runRoot,
				cwd,
				execution,
				paths,
				state,
				lease,
				runStore,
				logger,
				activeRun,
			};
			await logger.record({
				type: "run.started",
				workflowId: workflow.id,
				cwd,
				workspace,
			});
			await commitRunBoundary(session, `run started: ${workflow.id}`);
			return session;
		} catch (error) {
			await lease.release();
			this.failActiveRun(runRoot, activeRun);
			throw error;
		}
	}

	private async openRunSession(
		runRoot: string,
		lease: NornRunLease,
	): Promise<RunSession> {
		const activeRun = this.startActiveRun(runRoot);
		try {
			const state = await NornRunStateStore.load(runRoot);
			const currentState = state.currentState();
			if (currentState.status === "completed")
				throw new Error(`Run is already completed: ${runRoot}`);
			const runStore = await NornRunStore.open(runRoot);
			const currentRoot = runCurrentRoot(runRoot);
			const logger = await NornRunLogger.load(
				join(currentRoot, MANIFEST_FILE_NAME),
				createRunFileCoordinator(runRoot),
			);
			const paths: NornWorkflowPaths = {
				project: currentState.projectRoot ?? resolve(runRoot, "../../.."),
				workspace: currentState.workspace,
			};
			const execution = await this.buildExecutionContext({
				id: currentState.id,
				currentRoot,
				paths,
				signal: activeRun.controller.signal,
				logger,
			});
			return {
				runRoot,
				cwd: process.cwd(),
				execution,
				paths,
				state,
				lease,
				runStore,
				logger,
				activeRun,
			};
		} catch (error) {
			this.failActiveRun(runRoot, activeRun);
			throw error;
		}
	}

	private async buildExecutionContext(input: {
		readonly id: string;
		readonly currentRoot: string;
		readonly paths: NornWorkflowPaths;
		readonly signal: AbortSignal;
		readonly logger: NornRunLogger;
	}): Promise<NornExecutionContext> {
		const logsRoot = join(input.currentRoot, "logs");
		await mkdir(input.paths.workspace, { recursive: true });
		await mkdir(logsRoot, { recursive: true });
		const files = createRunFileCoordinator(dirname(input.currentRoot));
		return new NornExecutionContext({
			id: input.id,
			runRoot: input.currentRoot,
			signal: input.signal,
			agentDir: this.input.agentDir,
			responseCollector: this.responseCollector,
			logger: input.logger,
			logs: new NornRunLogs(logsRoot, files),
		});
	}

	private startActiveRun(runRoot: string): ActiveRun {
		if (this.activeRuns.has(runRoot))
			throw new Error(`Run is already active in this engine: ${runRoot}`);
		const controller = new AbortController();
		let finish: () => void;
		const finished = new Promise<void>((resolvePromise) => {
			finish = resolvePromise;
		});
		const abortFromParent = () => controller.abort(this.input.signal?.reason);
		if (this.input.signal?.aborted) abortFromParent();
		else
			this.input.signal?.addEventListener("abort", abortFromParent, {
				once: true,
			});
		const activeRun: ActiveRun = {
			controller,
			finished,
			finish: () => finish(),
			dispose: () =>
				this.input.signal?.removeEventListener("abort", abortFromParent),
		};
		this.activeRuns.set(runRoot, activeRun);
		return activeRun;
	}

	private finishActiveRun(runRoot: string, activeRun: ActiveRun): void {
		if (this.activeRuns.get(runRoot) !== activeRun) return;
		this.activeRuns.delete(runRoot);
		activeRun.dispose();
		activeRun.finish();
	}

	private failActiveRun(runRoot: string, activeRun: ActiveRun): void {
		if (this.activeRuns.get(runRoot) === activeRun)
			this.activeRuns.delete(runRoot);
		activeRun.dispose();
		activeRun.finish();
	}
}

function defaultRunRoot(cwd: string, id: string): string {
	return join(resolve(cwd), RUNS_DIR_NAME, "runs", id);
}

function toWorkflowStep(
	workflow: NornAnyWorkflowDeclaration,
	step: NonNullable<NornRunState["current"]>,
): WorkflowStep {
	return {
		workflow,
		args: step.args,
		interruption: step.interruption,
	};
}

function toRunStateStep(
	step: WorkflowStep,
): NonNullable<NornRunState["current"]> {
	return {
		workflowId: step.workflow.id,
		args: step.args,
		cwd: "",
		env: {},
		interruption: step.interruption,
	};
}

function shouldPauseForGate(step: WorkflowStep): boolean {
	return (
		step.interruption?.status === "pending" && step.workflow.gate !== undefined
	);
}

function throwIfRunAborted(activeRun: ActiveRun): void {
	if (!activeRun.controller.signal.aborted) return;
	const reason: unknown = activeRun.controller.signal.reason;
	if (reason instanceof Error) throw reason;
	throw new Error(
		typeof reason === "string" && reason.length > 0 ? reason : "Run aborted",
	);
}

function isRunStopped(session: RunSession, error: unknown): boolean {
	return (
		error instanceof NornRunStoppedError ||
		session.activeRun.controller.signal.reason instanceof NornRunStoppedError
	);
}

function interruptedLaunchResult(
	run: RunIdentity,
	workflow: NornAnyWorkflowDeclaration,
	args: unknown,
	interruption: {
		readonly description?: string;
		readonly fields?: readonly string[];
	},
): NornInterruptedRunResult {
	if (!workflow.gate) throw new Error(`Workflow is not gated: ${workflow.id}`);
	if (!interruption.description)
		throw new Error(
			`Interrupted workflow is missing description: ${workflow.id}`,
		);
	return {
		status: "interrupted",
		id: run.id,
		name: run.name,
		workspace: run.workspace,
		cwd: run.cwd,
		workflowId: workflow.id,
		interruption: {
			workflowId: workflow.id,
			args,
			description: interruption.description,
			fields: interruption.fields,
		},
	};
}

type RunIdentity = {
	readonly id: string;
	readonly name: string;
	readonly workspace: string;
	readonly cwd: string;
};

async function recordRunEvent(
	session: RunSession,
	event: { readonly type: string; readonly [key: string]: unknown },
): Promise<void> {
	await session.logger.record(event);
}

async function commitRunBoundary(
	session: RunSession,
	message: string,
): Promise<void> {
	await session.lease.assertOwned();
	await session.runStore.snapshotCurrent(message);
}

async function assertWorkspaceBoundary(
	session: RunSession,
	workspace: string,
): Promise<void> {
	await session.lease.assertOwned();
	await session.runStore.assertWorkspaceCanBeSnapshotted(workspace);
}
