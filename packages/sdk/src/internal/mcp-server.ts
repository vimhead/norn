import {
	McpServer,
	fromJsonSchema,
	type ServerContext,
	type CallToolResult,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { errorMessage, NornProjectLoadError } from "./errors.ts";
import type { NornRuntime } from "../runtime.ts";
import type { NornProjectInspection } from "../index.ts";
import { isPlainObject } from "../schema.ts";

import { Type, type Static, type TSchema } from "typebox";
import { registerDocumentationResources } from "./documentation-resources.ts";
import manifest from "../../package.json" with { type: "json" };
import * as schemas from "./mcp-schemas.ts";
import { NornExecutorStartupError } from "./executor-startup.ts";
import { renderNornWorkflowsIntro } from "../workflows-intro.ts";

async function toolResult(execute: () => unknown): Promise<CallToolResult> {
	try {
		const result = await execute();
		return {
			structuredContent: result,
			content: [
				{
					type: "text",
					text: typeof result === "string" ? result : JSON.stringify(result),
				},
			],
		};
	} catch (error) {
		return toolFailure(error);
	}
}

function toolFailure(error: unknown): CallToolResult {
	const details = describeNornError(error);
	return {
		isError: true,
		structuredContent: details,
		content: [{ type: "text", text: JSON.stringify(details) }],
	};
}

const run = Type.String({
	minLength: 1,
	description:
		"Run ID, generated name, or run path from a workflow tool or runs.list.",
});
const runParams = Type.Object({ run });

export function serveRuntime(runtime: NornRuntime): void {
	const { name } = runtime.inspection.project;
	const { version } = manifest;
	serveStdio(() => {
		const server = new McpServer(
			{ name, version },
			{
				instructions: [
					"Use when a task benefits from a reusable TypeScript workflow, with or without agents.",
					`Norn ${version} exposes each project entrypoint as a tool. Call it with its declared arguments, then use runs.wait or runs.inspect with the returned id. Use project.inspect for registration diagnostics, configuration and gates.`,
					"To author or repair a capability, read the norn://docs/index MCP resource and follow its links to the relevant guides and runnable examples.",
				].join("\n"),
			},
		);
		const runtimeTools = new Set<string>();
		function register<Input extends TSchema, Output extends TSchema>(tool: {
			name: string;
			description: `Use when ${string}`;
			input: Input;
			output: Output;
			execute: (
				args: Static<Input>,
				context: ServerContext,
			) => Static<Output> | Promise<Static<Output>>;
		}) {
			runtimeTools.add(tool.name);
			server.registerTool(
				tool.name,
				{
					description: tool.description,
					inputSchema: fromJsonSchema<Static<Input>>({
						...tool.input,
						additionalProperties: false,
					}),
					outputSchema: fromJsonSchema(tool.output),
				},
				(args, context) => toolResult(() => tool.execute(args, context)),
			);
		}
		registerDocumentationResources(server, version);
		register({
			name: "runtime.inspect",
			description:
				"Use when checking the application identity and installed Norn version.",
			input: Type.Object({}),
			output: schemas.runtime,
			execute: () => ({ version, name }),
		});
		register({
			name: "project.inspect",
			description:
				"Use when inspecting workflow contracts, internal steps, gates, configuration or registration diagnostics.",
			input: Type.Object({}),
			output: schemas.projectInspection,
			execute: () => inspection,
		});
		register({
			name: "runs.resume",
			description:
				"Use when answering an interrupted gate or continuing a pendingResume run after rollback.",
			input: Type.Object({
				run,
				args: Type.Optional(
					Type.Unknown({
						description:
							"For an interruption supply a patch limited to editable gate fields. Omit for pendingResume.",
					}),
				),
			}),
			output: schemas.runInfo,
			execute: (input) => {
				assertReady();
				return runtime.resumeRun(input);
			},
		});
		register({
			name: "runs.list",
			description: "Use when locating runs in the current project.",
			input: Type.Object({}),
			output: Type.Array(schemas.runInfo),
			execute: () => runtime.listRuns(),
		});
		register({
			name: "runs.inspect",
			description:
				"Use when checking a run's status, health, interruption, failure or outcome without waiting.",
			input: runParams,
			output: schemas.runInfo,
			execute: ({ run }) => runtime.inspectRun(run),
		});
		register({
			name: "runs.wait",
			description:
				"Use when waiting for a run to finish, fail, stop, interrupt or become unhealthy.",
			input: runParams,
			output: schemas.runInfo,
			execute: ({ run }, context) =>
				runtime.waitRun({
					run,
					signal: context.mcpReq.signal,
					onProgress: async (progress) => {
						const progressToken = context.mcpReq._meta?.progressToken;
						if (progressToken !== undefined)
							await context.mcpReq.notify({
								method: "notifications/progress",
								params: { progressToken, progress },
							});
					},
				}),
		});
		register({
			name: "runs.logs",
			description:
				"Use when reading a snapshot of a run's chronological events.",
			input: runParams,
			output: schemas.events,
			execute: async ({ run }) => runtime.readRunEvents(run),
		});
		register({
			name: "runs.metrics",
			description:
				"Use when measuring workflow, agent and command durations, token usage and costs.",
			input: runParams,
			output: schemas.metrics,
			execute: ({ run }) => runtime.runMetrics(run),
		});
		register({
			name: "runs.checkpoints",
			description: "Use when choosing a rollback point for a run.",
			input: runParams,
			output: schemas.checkpoints,
			execute: ({ run }) => runtime.listCheckpoints(run),
		});
		register({
			name: "runs.rollback",
			description:
				"Use when restoring a failed or stopped run to a checkpoint before calling runs.resume.",
			input: Type.Object({
				run,
				checkpointId: Type.String({
					minLength: 1,
					description:
						"Active checkpoint ID from runs.checkpoints for this run.",
				}),
			}),
			output: schemas.runInfo,
			execute: (input) => runtime.rollbackRun(input),
		});
		register({
			name: "runs.stop",
			description:
				"Use when stopping a running executor while preserving its state for inspection or rollback.",
			input: runParams,
			output: schemas.runInfo,
			execute: ({ run }) => runtime.signalRun(run, "SIGTERM"),
		});
		register({
			name: "runs.kill",
			description:
				"Use when a running executor did not respond to runs.stop and must be force-stopped.",
			input: runParams,
			output: schemas.runInfo,
			execute: ({ run }) => runtime.signalRun(run, "SIGKILL"),
		});
		register({
			name: "runs.delete",
			description:
				"Use when permanently deleting one inactive run and all its evidence.",
			input: runParams,
			output: schemas.deletedRun,
			execute: ({ run }) => runtime.deleteRun(run),
		});
		register({
			name: "runs.prune",
			description:
				"Use when previewing or removing checkpoint history or entire completed and failed runs. Check each run's status for failures.",
			input: Type.Object({
				dryRun: Type.Boolean({
					description:
						"Set true to preview eligible runs without changing files; false to apply.",
				}),
				deleteRuns: Type.Boolean({
					description:
						"Set true to delete entire runs; false to prune checkpoint storage only.",
				}),
				olderThan: Type.Optional(
					Type.String({
						description:
							"Age since completion or failure, e.g. 24h (default) or 7d. Omit with all.",
						pattern: "^[0-9]+(\\.[0-9]+)?(ms|s|m|h|d|w)$",
					}),
				),
				all: Type.Optional(
					Type.Boolean({
						description:
							"Ignore age. Requires deleteRuns and excludes olderThan.",
					}),
				),
			}),
			output: schemas.pruneResult,
			execute: ({ dryRun, deleteRuns, olderThan, all }) =>
				runtime.pruneRuns({
					dryRun,
					deleteRuns,
					olderThan: olderThan ?? null,
					all: all === true,
				}),
		});

		const inspection = inspectMcpWorkflows(runtime.inspection, runtimeTools);
		function assertReady() {
			if (!inspection.isComplete) throw new NornProjectLoadError(inspection);
		}
		const runInfoSchema: TSchema = schemas.runInfo;
		const outputSchema = fromJsonSchema(runInfoSchema);
		for (const {
			id,
			isEntrypoint,
			instructions,
			argsSchema,
		} of inspection.workflows) {
			if (!isEntrypoint) continue;
			server.registerTool(
				id,
				{
					description: instructions,
					inputSchema: fromJsonSchema<Record<string, unknown>>(argsSchema),
					outputSchema,
				},
				(args, context) =>
					toolResult(() => {
						assertReady();
						const configOverride = context.mcpReq._meta?.["vimhead.dev/config"];
						if (configOverride !== undefined && !isPlainObject(configOverride))
							throw new Error(
								"vimhead.dev/config must be an object keyed by workflow or scope",
							);
						return runtime.startRun({ workflowId: id, args, configOverride });
					}),
			);
		}
		server.registerResource(
			"entrypoints",
			"norn://project/entrypoints",
			{
				description:
					"Use when preparing a compact snapshot of workflow tools for a host prompt.",
				mimeType: "text/plain",
			},
			(uri) => {
				assertReady();
				return {
					contents: [
						{
							uri: uri.href,
							mimeType: "text/plain",
							text: renderNornWorkflowsIntro(inspection.workflows),
						},
					],
				};
			},
		);
		return server;
	});
}

function inspectMcpWorkflows(
	inspection: NornProjectInspection,
	reserved: ReadonlySet<string>,
): NornProjectInspection {
	const diagnostics = [...inspection.diagnostics];
	const workflows = inspection.workflows.filter(
		({ id, isEntrypoint, scope, argsSchema }) => {
			if (!isEntrypoint) return true;
			const conflict = reserved.has(id) || Object.hasOwn(Object.prototype, id);
			if (!conflict && argsSchema.type === "object") return true;
			diagnostics.push({
				workflowId: id,
				scopeId: scope?.id ?? null,
				stage: "schema",
				message: conflict
					? "Workflow ID conflicts with a reserved MCP tool name: " + id
					: "MCP workflow tools require object arguments: " + id,
				issues: [],
			});
			return false;
		},
	);
	return {
		...inspection,
		workflows,
		diagnostics,
		isComplete: diagnostics.length === 0,
	};
}

function describeNornError(error: unknown) {
	return {
		code: errorCode(error),
		message: errorMessage(error),
		...(error instanceof NornExecutorStartupError ? error.details : {}),
		...(error instanceof NornProjectLoadError
			? { isComplete: error.isComplete, diagnostics: error.diagnostics }
			: {}),
	};
}
function errorCode(error: unknown): string {
	if (error instanceof NornExecutorStartupError)
		return "EXECUTOR_STARTUP_FAILED";
	if (error instanceof NornProjectLoadError) return error.code;
	if (error instanceof SyntaxError) return "INVALID_JSON";
	return "NORN_ERROR";
}
