import { Type, type TSchema } from "typebox";

function listOf<Item extends TSchema>(item: Item) {
	return Type.Immutable(Type.Array(item));
}

const dictionary = Type.Record(Type.String(), Type.Unknown());
const nullableText = Type.Union([Type.String(), Type.Null()]);

export const runtime = Type.Object({
	version: Type.String(),
	name: Type.String(),
});
const configSchema = Type.Union([dictionary, Type.Null()]);
const discovery = {
	isComplete: Type.Boolean(),
	diagnostics: listOf(
		Type.Object({
			scopeId: nullableText,
			workflowId: nullableText,
			stage: Type.Enum(["declaration", "config", "duplicate", "schema"]),
			message: Type.String(),
			issues: listOf(
				Type.Object({
					message: Type.String(),
					keyword: Type.String(),
					schemaPath: Type.String(),
					instancePath: Type.String(),
					params: Type.Object({}),
				}),
			),
		}),
	),
};

const workflow = {
	id: Type.String(),
	instructions: Type.Optional(Type.String()),
	isEntrypoint: Type.Boolean(),
	configKey: Type.String(),
};

export const projectInspection = Type.Object({
	...discovery,
	workflows: listOf(
		Type.Object({
			...workflow,
			scope: Type.Optional(
				Type.Object({
					id: Type.String(),
					configKey: Type.String(),
					configSchema,
				}),
			),
			argsSchema: dictionary,
			configSchema,
			gate: Type.Union([
				Type.Object({
					enabled: Type.Literal(true),
					fields: Type.Optional(listOf(Type.String())),
				}),
				Type.Null(),
			]),
		}),
	),
	project: Type.Object({
		cwd: Type.String(),
		name: Type.String(),
		runsRoot: Type.String(),
		configurations: listOf(
			Type.Object({
				key: Type.String(),
				scopeId: nullableText,
				configSchema,
				config: Type.Optional(Type.Unknown()),
			}),
		),
	}),
});

const runIdentity = {
	id: Type.String(),
	name: Type.String(),
	path: Type.String(),
};
const runStatus = Type.Enum([
	"running",
	"interrupted",
	"stopped",
	"pendingResume",
	"completed",
	"failed",
]);
const metadata = Type.Optional(
	Type.Object({
		summary: Type.Optional(Type.String()),
		logs: Type.Optional(
			Type.Record(Type.String(), Type.Object({ id: Type.String() })),
		),
		data: Type.Optional(dictionary),
	}),
);

export const runInfo = Type.Object({
	...runIdentity,
	version: Type.Integer(),
	paths: Type.Object({ project: Type.String(), workspace: Type.String() }),
	entrypointWorkflowId: Type.String(),
	currentWorkflowId: Type.Optional(Type.String()),
	status: runStatus,
	health: Type.Enum(["healthy", "unhealthy"]),
	interruption: Type.Optional(
		Type.Object({
			workflowId: Type.String(),
			args: Type.Unknown(),
			description: Type.String(),
			fields: Type.Optional(listOf(Type.String())),
		}),
	),
	outcome: Type.Optional(
		Type.Object({
			workflowId: Type.String(),
			completedAt: Type.String(),
			status: Type.Enum(["completed", "failed"]),
			metadata,
		}),
	),
	failed: Type.Optional(
		Type.Object({
			workflowId: Type.String(),
			error: Type.String(),
			metadata,
			failedAt: Type.String(),
		}),
	),
	startedAt: Type.String(),
	updatedAt: Type.String(),
});

export const checkpoints = listOf(
	Type.Object({
		id: Type.String(),
		path: Type.String(),
		index: Type.Integer(),
		message: Type.String(),
		createdAt: Type.String(),
	}),
);

export const events = listOf(dictionary);
export const deletedRun = Type.Object(runIdentity);
export const pruneResult = Type.Object({
	mode: Type.Enum(["checkpoints", "runs"]),
	dryRun: Type.Boolean(),
	olderThan: nullableText,
	runs: listOf(
		Type.Object({
			...runIdentity,
			status: Type.Enum(["planned", "pruned", "skipped", "failed"]),
			reason: Type.Optional(Type.String()),
		}),
	),
});

const tokenCategories = {
	input: Type.Number(),
	output: Type.Number(),
	cacheRead: Type.Number(),
	cacheWrite: Type.Number(),
};
const agentUsage = Type.Object({
	...tokenCategories,
	reasoning: Type.Optional(Type.Number()),
	totalTokens: Type.Number(),
	cost: Type.Object({ ...tokenCategories, total: Type.Number() }),
});
const timing = {
	startedAt: Type.String(),
	endedAt: Type.Optional(Type.String()),
	wallMs: Type.Number(),
};
const step = {
	...timing,
	index: Type.Integer(),
	label: Type.String(),
	status: Type.Enum(["running", "completed", "failed"]),
};
const totals = {
	...timing,
	agentsMs: Type.Number(),
	commandsMs: Type.Number(),
	agentUsage,
};
export const metrics = Type.Object({
	...totals,
	status: runStatus,
	activeMs: Type.Number(),
	gateWaitMs: Type.Number(),
	workflowsMs: Type.Number(),
	workflowOwnMs: Type.Number(),
	workflows: listOf(
		Type.Object({
			...totals,
			index: Type.Integer(),
			workflowId: Type.String(),
			status: Type.Enum(["running", "completed", "failed", "transitioned"]),
			ownMs: Type.Number(),
			agents: listOf(
				Type.Object({
					...step,
					attempts: Type.Optional(Type.Integer()),
					usage: agentUsage,
				}),
			),
			commands: listOf(
				Type.Object({
					...step,
					exitCode: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
					killed: Type.Optional(Type.Boolean()),
				}),
			),
		}),
	),
});
