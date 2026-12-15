import {
	SessionManager,
	createAgentSessionFromServices,
	createAgentSessionServices,
	createEventBus,
	type AgentSession,
	type AgentSessionServices,
	type CreateAgentSessionOptions,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type {
	NornAgentCreateSessionInput,
	NornAgentModelReference,
	NornAgentPromptInput,
	NornAgentRunRawAttempt,
	NornAgentRunResult,
	NornAgentSession,
	NornAgentSessionEvents,
	NornAgentSinglePromptInput,
	NornAgentUsage,
} from "@vimhead.dev/norn";
import { AGENT_RESPONSE_TOOL_NAME } from "@vimhead.dev/norn-core/agent-protocol";
import { inspectSchema } from "@vimhead.dev/norn/schema";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { requireAbsoluteWorkingDirectory } from "./working-directory.ts";
import { type StaticDecode, type TSchema } from "typebox";
import { resolveNornAgentDirectory } from "./agent-directory.ts";
import {
	NornAgentResponseCollector,
	NornAgentResponseToolFactory,
	type NornCapturedAgentResponse,
} from "./agent-response-tool.ts";
import { errorMessage } from "./errors.ts";
import { safeFileName } from "./file-names.ts";
import type { NornRunLogs } from "./logs.ts";
import type { NornRunLogger } from "./run-log.ts";
import {
	agentUsageFromValue,
	emptyAgentUsage,
	totalAgentUsage,
} from "./usage.ts";

const DEFAULT_AGENT_ATTEMPTS = 3;
const SNAPSHOT_DATE = /(?:^|[.-])\d{4}(?:\d{4}|-\d{2}-\d{2})(?:[.-]|$)/;
const NUMERIC_VERSION = /^\d+(?:[.-]\d+)*$/;

type AgentModel = NonNullable<CreateAgentSessionOptions["model"]>;

function compareVersions(left: bigint[], right: bigint[]): number {
	for (let index = 0; index < Math.min(left.length, right.length); index++) {
		if (left[index] !== right[index])
			return left[index] > right[index] ? 1 : -1;
	}
	return left.length - right.length;
}

function selectLatestModel(input: {
	readonly pattern: string;
	readonly models: readonly AgentModel[];
}): AgentModel | undefined {
	const [prefix, suffix] = input.pattern.split("*");
	let latest: { model: AgentModel; version: bigint[] } | undefined;
	for (const model of input.models) {
		const { id } = model;
		if (!id.startsWith(prefix) || !id.endsWith(suffix)) continue;
		if (SNAPSHOT_DATE.test(id)) continue;
		const match = id.slice(prefix.length, id.length - suffix.length);
		if (!NUMERIC_VERSION.test(match)) continue;
		const version = match.split(/[.-]/).map(BigInt);
		if (latest) {
			const order = compareVersions(version, latest.version);
			if (order < 0 || (order === 0 && id >= latest.model.id)) continue;
		}
		latest = { model, version };
	}
	return latest?.model;
}

type NornAgentRunnerInput = {
	readonly id: string;
	readonly runRoot: string;
	readonly signal?: AbortSignal;
	readonly thinkingLevel?: CreateAgentSessionOptions["thinkingLevel"];
	readonly agentDir?: string;
	readonly logs: NornRunLogs;
	readonly logger: NornRunLogger;
	readonly responseCollector: NornAgentResponseCollector;
};

type CreatedNornAgentSessionInput = NornAgentRunnerInput & {
	readonly label: string;
	readonly cwd: string;
	readonly session: AgentSession;
	readonly events: NornAgentSessionEvents;
};

export class NornAgentRunner {
	private readonly responseToolFactory: NornAgentResponseToolFactory;

	constructor(private readonly input: NornAgentRunnerInput) {
		this.responseToolFactory = new NornAgentResponseToolFactory(
			input.responseCollector,
		);
	}

	async createSession(
		agentInput: NornAgentCreateSessionInput,
	): Promise<NornAgentSession> {
		const cwd = requireAbsoluteWorkingDirectory(agentInput.cwd);
		const sessionDir = resolve(this.input.runRoot, "sessions");
		await mkdir(sessionDir, { recursive: true });

		const eventBus = createEventBus();
		const agentDir =
			this.input.agentDir ??
			resolveNornAgentDirectory({ home: homedir(), environment: process.env });
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			resourceLoaderOptions: {
				eventBus,
				systemPromptOverride: systemPromptOverride(agentInput),
				appendSystemPromptOverride: appendSystemPromptOverride(agentInput),
			},
		});
		const loader = services.resourceLoader;
		const errors = [
			...services.diagnostics
				.filter((diagnostic) => diagnostic.type === "error")
				.map((diagnostic) => diagnostic.message),
			...loader
				.getExtensions()
				.errors.map(
					(error) => `Failed to load extension ${error.path}: ${error.error}`,
				),
		];
		if (errors.length > 0) throw new Error(errors.join("\n"));
		const customTools = agentInput.customTools ?? [];
		assertCustomToolNames({
			tools: customTools,
			reservedNames: [
				"read",
				"bash",
				"edit",
				"write",
				"grep",
				"find",
				"ls",
				"powershell",
				AGENT_RESPONSE_TOOL_NAME,
				...loader
					.getExtensions()
					.extensions.flatMap((extension) => [...extension.tools.keys()]),
			],
		});
		const { model, requestedModel } = this.selectModel({
			models: agentInput.models,
			services,
		});
		let session: AgentSession | undefined;
		try {
			({ session } = await createAgentSessionFromServices({
				services,
				sessionManager: SessionManager.create(cwd, sessionDir),
				tools: withAgentResponseTool(agentInput.tools),
				customTools: [this.responseToolFactory.create(), ...customTools],
				model,
				thinkingLevel: agentInput.thinkingLevel ?? this.input.thinkingLevel,
			}));
			await agentInput.beforeSessionStart?.({ events: eventBus });
			await session.bindExtensions({});
			await this.input.logger.record({
				type: "agent.spawned",
				label: agentInput.label,
				cwd,
				requestedModel,
				model: { provider: model.provider, id: model.id },
			});
			return new CreatedNornAgentSession({
				...this.input,
				label: agentInput.label,
				cwd,
				session,
				events: eventBus,
			});
		} catch (error) {
			const errors = [error];
			try {
				session?.dispose();
			} catch (cleanupError) {
				errors.push(cleanupError);
			}
			if (errors.length > 1)
				throw new AggregateError(errors, "Agent creation and cleanup failed");
			throw error;
		}
	}

	private selectModel(input: {
		readonly models: NornAgentCreateSessionInput["models"];
		readonly services: AgentSessionServices;
	}): { model: AgentModel; requestedModel: NornAgentModelReference } {
		if (!Array.isArray(input.models) || input.models.length === 0)
			throw new Error("Agent models must be a non-empty ordered list");
		for (const [index, reference] of input.models.entries()) {
			if (
				!reference ||
				typeof reference.provider !== "string" ||
				reference.provider.trim().length === 0 ||
				typeof reference.id !== "string" ||
				reference.id.trim().length === 0
			)
				throw new Error(
					`Agent models[${index}] requires non-empty provider and id strings`,
				);
			if (reference.provider.includes("*"))
				throw new Error(`Agent models[${index}] requires an exact provider`);
			if (reference.id.indexOf("*") !== reference.id.lastIndexOf("*"))
				throw new Error(
					`Agent models[${index}] allows only one version wildcard`,
				);
		}
		const { modelRuntime } = input.services;
		const reasons: string[] = [];
		for (const { provider, id } of input.models) {
			const name = `${provider}/${id}`;
			const isPattern = id.includes("*");
			const model = isPattern
				? selectLatestModel({
						pattern: id,
						models: modelRuntime.getModels(provider),
					})
				: modelRuntime.getModel(provider, id);
			if (!model) {
				reasons.push(
					`${name}: ${isPattern ? "no matching version" : "not registered"}`,
				);
				continue;
			}
			if (!modelRuntime.hasConfiguredAuth(provider)) {
				reasons.push(`${name}: no configured credentials`);
				continue;
			}
			return { model, requestedModel: { provider, id } };
		}
		throw new Error(`No usable agent models:\n${reasons.join("\n")}`);
	}

	async prompt<ResponseSchema extends TSchema>(
		agentInput: NornAgentSinglePromptInput<ResponseSchema>,
	): Promise<StaticDecode<ResponseSchema>> {
		const agent = await this.createSession(agentInput);
		try {
			return await agent.prompt(agentInput);
		} finally {
			await agent.dispose();
		}
	}
}

function systemPromptOverride(
	agentInput: NornAgentCreateSessionInput,
): (() => string) | undefined {
	const systemPrompt = agentInput.systemPrompt;
	return systemPrompt === undefined ? undefined : () => systemPrompt;
}

function appendSystemPromptOverride(
	agentInput: NornAgentCreateSessionInput,
): ((base: string[]) => string[]) | undefined {
	const appendSystemPrompt = agentInput.appendSystemPrompt;
	return appendSystemPrompt === undefined
		? undefined
		: (base) => [...base, ...appendSystemPrompt];
}

class CreatedNornAgentSession implements NornAgentSession {
	readonly label: string;
	readonly cwd: string;
	readonly events: NornAgentSessionEvents;
	private isDisposed = false;

	constructor(private readonly input: CreatedNornAgentSessionInput) {
		this.label = input.label;
		this.cwd = input.cwd;
		this.events = input.events;
	}

	async prompt<ResponseSchema extends TSchema>(
		agentInput: NornAgentPromptInput<ResponseSchema>,
	): Promise<StaticDecode<ResponseSchema>> {
		return (await this.promptWithResult(agentInput)).response;
	}

	private async promptWithResult<ResponseSchema extends TSchema>(
		agentInput: NornAgentPromptInput<ResponseSchema>,
	): Promise<NornAgentRunResult<ResponseSchema>> {
		if (this.isDisposed)
			throw new Error(`Workflow agent session is disposed: ${this.label}`);
		const maxAttempts = Math.max(
			1,
			Math.floor(agentInput.maxAttempts ?? DEFAULT_AGENT_ATTEMPTS),
		);
		const attempts: NornAgentRunRawAttempt[] = [];
		const startedAtMs = Date.now();
		let isTerminalEventRecorded = false;
		await this.input.logger.record({
			type: "agent.started",
			label: this.label,
			cwd: this.cwd,
			maxAttempts,
		});

		try {
			for (let attempt = 1; attempt <= maxAttempts; attempt++) {
				await this.input.logger.record({
					type: "agent.attempt.started",
					label: this.label,
					attempt,
				});
				const raw = await this.runAttempt(
					agentInput,
					attempt,
					attempts.at(-1)?.error,
				);
				const rawAttempt: NornAgentRunRawAttempt = { attempt, ...raw };
				attempts.push(rawAttempt);

				try {
					if (!raw.responseToolCalled)
						throw new Error(`Agent did not call ${AGENT_RESPONSE_TOOL_NAME}`);
					const response = raw.toolResponse as StaticDecode<ResponseSchema>;
					const usage = totalAgentUsage(
						attempts.map((candidate) => candidate.usage),
					);
					const result: NornAgentRunResult<ResponseSchema> = {
						label: this.label,
						cwd: this.cwd,
						response,
						usage,
						raw: { ...raw, usage, attempts },
					};
					await this.input.logs.write(
						`agents/${safeFileName(this.label)}.json`,
						JSON.stringify(result, null, 2),
					);
					isTerminalEventRecorded = true;
					await this.input.logger.record({
						type: "agent.completed",
						label: this.label,
						attempts: attempt,
						durationMs: Date.now() - startedAtMs,
						usage,
					});
					return result;
				} catch (error) {
					const message = errorMessage(error);
					attempts[attempts.length - 1] = { ...rawAttempt, error: message };
					await this.input.logs.write(
						`agents/${safeFileName(this.label)}.attempt-${attempt}.raw.json`,
						JSON.stringify(
							{ label: this.label, cwd: this.cwd, raw: attempts.at(-1) },
							null,
							2,
						),
					);
					await this.input.logger.record({
						type: "agent.attempt.failed",
						label: this.label,
						attempt,
						error: message,
					});
					if (attempt === maxAttempts) {
						const usage = totalAgentUsage(
							attempts.map((candidate) => candidate.usage),
						);
						isTerminalEventRecorded = true;
						await this.input.logger.record({
							type: "agent.failed",
							label: this.label,
							attempts: attempt,
							durationMs: Date.now() - startedAtMs,
							usage,
							error: message,
						});
						throw new Error(
							`Agent ${this.label} did not return a valid structured response after ${attempt} attempt(s). Raw output saved to logs/agents/${safeFileName(this.label)}.attempt-${attempt}.raw.json: ${message}`,
						);
					}
				}
			}

			throw new Error(`Agent ${this.label} did not run`);
		} catch (error) {
			if (!isTerminalEventRecorded) {
				await this.input.logger.record({
					type: "agent.failed",
					label: this.label,
					attempts: attempts.length,
					durationMs: Date.now() - startedAtMs,
					usage: totalAgentUsage(attempts.map((candidate) => candidate.usage)),
					error: errorMessage(error),
				});
			}
			throw error;
		}
	}

	async dispose(): Promise<void> {
		if (this.isDisposed) return;
		this.isDisposed = true;
		const errors: unknown[] = [];
		try {
			await this.input.session.abort();
		} catch (error) {
			errors.push(error);
		}
		try {
			this.input.session.dispose();
		} catch (error) {
			errors.push(error);
		}
		if (errors.length)
			throw new AggregateError(errors, "Agent disposal failed");
		await this.input.logger.record({
			type: "agent.disposed",
			label: this.label,
		});
	}

	private async runAttempt<ResponseSchema extends TSchema>(
		agentInput: NornAgentPromptInput<ResponseSchema>,
		attempt: number,
		previousError: string | undefined,
	): Promise<Omit<NornAgentRunRawAttempt, "attempt" | "error">> {
		const responseRunId = `${this.input.id}:${attempt}:${randomUUID()}`;
		const messages: unknown[] = [];
		let text = "";
		const releaseResponseSlot = this.input.responseCollector.begin(
			responseRunId,
			this.label,
			agentInput.response,
		);
		const unsubscribe = this.input.session.subscribe((event) => {
			if (
				event.type === "message_update" &&
				event.assistantMessageEvent.type === "text_delta"
			) {
				text += event.assistantMessageEvent.delta;
			}
			if (event.type === "message_end" && event.message)
				messages.push(event.message);
		});
		const abortNestedSession = () => {
			void this.input.session.abort();
		};
		this.input.signal?.addEventListener("abort", abortNestedSession, {
			once: true,
		});

		let capturedResponse: NornCapturedAgentResponse = { called: false };
		try {
			this.input.signal?.throwIfAborted();
			await this.input.session.prompt(
				withResponseToolInstruction(
					agentInput.prompt,
					agentInput.response,
					this.label,
					responseRunId,
					attempt,
					previousError,
				),
				{
					...agentInput.options,
					source: agentInput.options?.source ?? "extension",
				},
			);
			this.input.signal?.throwIfAborted();
			capturedResponse = this.input.responseCollector.get(responseRunId);
			if (!capturedResponse.called) {
				await this.promptForStructuredResponse(
					agentInput,
					responseRunId,
					attempt,
					previousError,
				);
				this.input.signal?.throwIfAborted();
				capturedResponse = this.input.responseCollector.get(responseRunId);
			}
		} finally {
			this.input.signal?.removeEventListener("abort", abortNestedSession);
			releaseResponseSlot();
			unsubscribe();
		}

		return {
			text: text.trim(),
			messages,
			responseToolCalled: capturedResponse.called,
			usage: usageFromMessages(messages),
			toolResponse: capturedResponse.response,
			sessionFile: this.input.session.sessionFile,
		};
	}

	private async promptForStructuredResponse<ResponseSchema extends TSchema>(
		agentInput: NornAgentPromptInput<ResponseSchema>,
		responseRunId: string,
		attempt: number,
		previousError: string | undefined,
	): Promise<void> {
		const activeToolNames = this.input.session.getActiveToolNames();
		await this.input.logger.record({
			type: "agent.response-finalization.started",
			label: this.label,
			attempt,
		});
		this.input.session.setActiveToolsByName([AGENT_RESPONSE_TOOL_NAME]);
		try {
			await this.input.session.prompt(
				withResponseToolFinalizationInstruction(
					agentInput.response,
					this.label,
					responseRunId,
					attempt,
					previousError,
				),
				{
					...agentInput.options,
					source: agentInput.options?.source ?? "extension",
				},
			);
			await this.input.logger.record({
				type: "agent.response-finalization.completed",
				label: this.label,
				attempt,
			});
		} catch (error) {
			await this.input.logger.record({
				type: "agent.response-finalization.failed",
				label: this.label,
				attempt,
				error: errorMessage(error),
			});
			throw error;
		} finally {
			this.input.session.setActiveToolsByName(activeToolNames);
		}
	}
}

function usageFromMessages(messages: readonly unknown[]): NornAgentUsage {
	return totalAgentUsage(
		messages
			.map(usageFromMessage)
			.filter((usage): usage is NornAgentUsage => usage !== undefined),
	);
}

function usageFromMessage(message: unknown): NornAgentUsage | undefined {
	if (!message || typeof message !== "object" || !("usage" in message))
		return undefined;
	return (
		agentUsageFromValue((message as { usage?: unknown }).usage) ??
		emptyAgentUsage()
	);
}

function withResponseToolInstruction(
	prompt: string,
	responseSchema: TSchema,
	label: string,
	responseRunId: string,
	attempt: number,
	previousError: string | undefined,
): string {
	return [
		prompt,
		"",
		"Structured workflow response:",
		`Use the ${AGENT_RESPONSE_TOOL_NAME} tool as your final action to record the workflow response.`,
		"Do not emit the workflow response as assistant text or Markdown.",
		`Pass runId exactly as: ${responseRunId}`,
		`Pass label exactly as: ${label}`,
		"Pass the structured workflow response in the tool's response argument.",
		"The response argument must match this JSON Schema:",
		JSON.stringify(inspectSchema(responseSchema), null, 2),
		...(attempt > 1 && previousError
			? ["", `Previous structured response attempt failed: ${previousError}`]
			: []),
	].join("\n");
}

function withResponseToolFinalizationInstruction(
	responseSchema: TSchema,
	label: string,
	responseRunId: string,
	attempt: number,
	previousError: string | undefined,
): string {
	return [
		"Your previous workflow response turn ended without recording the structured response.",
		`Use the ${AGENT_RESPONSE_TOOL_NAME} tool now. It is the only active tool for this turn.`,
		"Do not answer in assistant text or Markdown.",
		`Pass runId exactly as: ${responseRunId}`,
		`Pass label exactly as: ${label}`,
		"Pass the structured workflow response in the tool's response argument, based on the work you already completed in this session.",
		"The response argument must match this JSON Schema:",
		JSON.stringify(inspectSchema(responseSchema), null, 2),
		...(attempt > 1 && previousError
			? ["", `Previous structured response attempt failed: ${previousError}`]
			: []),
	].join("\n");
}

function withAgentResponseTool(
	tools: readonly string[] | undefined,
): string[] | undefined {
	return tools === undefined
		? undefined
		: Array.from(new Set([...tools, AGENT_RESPONSE_TOOL_NAME]));
}

function assertCustomToolNames(input: {
	readonly tools: readonly ToolDefinition[];
	readonly reservedNames: readonly string[];
}): void {
	const names = new Set(input.reservedNames);
	for (const tool of input.tools) {
		if (names.has(tool.name))
			throw new Error(`Custom tool name collision: ${tool.name}`);
		names.add(tool.name);
	}
}
