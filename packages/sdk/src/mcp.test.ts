import {
	callTool,
	prepareApplication,
	writeApplication,
	connectRuntime,
	ToolError,
} from "../../../tests/helpers/mcp.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, expect, test, type TestContext } from "vitest";

async function fixture(context: TestContext) {
	const cwd = await mkdtemp(join(tmpdir(), "norn-mcp-"));
	context.onTestFinished(() => rm(cwd, { recursive: true, force: true }));

	await prepareApplication(cwd);
	return {
		cwd,
		open: async (modules: string[] = []) => {
			await writeApplication(cwd, modules);
			const client = await connectRuntime({ cwd });
			context.onTestFinished(() => client.close());
			return client;
		},
	};
}

test("MCP advertises typed tools and installed docs without a project", async (context) => {
	const { open } = await fixture(context);
	const client = await open();
	expect(client.getInstructions()).toMatch(/^Use when /);
	expect(await callTool(client, "runtime.inspect")).toMatchObject({
		version: client.getServerVersion()?.version,
	});
	const { tools } = await client.listTools();
	expect(tools).toHaveLength(14);
	for (const tool of tools) {
		expect(tool.description).toMatch(/^Use when /);
		expect(tool.inputSchema.additionalProperties).toBe(false);
		for (const property of Object.values(tool.inputSchema.properties ?? {}))
			expect(property).toHaveProperty("description");
		expect(tool.outputSchema).toBeDefined();
	}
	expect(
		(await client.listResources()).resources.map((resource) => resource.uri),
	).toContain("norn://docs/index");
	expect(
		(await client.readResource({ uri: "norn://docs/index" })).contents[0],
	).toMatchObject({
		mimeType: "text/markdown",
		text: expect.stringContaining("Norn"),
	});

	expect(await callTool(client, "project.inspect")).toMatchObject({
		isComplete: true,
		workflows: [],
	});
});

test("legacy MCP projects non-object results into the advertised result field", async (context) => {
	const { open, cwd } = await fixture(context);
	const client = await open();
	const legacy = await connectRuntime({ cwd, legacy: true });
	context.onTestFinished(() => legacy.close());
	const tool = (await legacy.listTools()).tools.find(
		(tool) => tool.name === "runs.list",
	);
	expect(tool?.outputSchema).toMatchObject({
		type: "object",
		properties: { result: { type: "array" } },
	});

	expect(await callTool(client, "runs.list")).toEqual([]);
	expect(await callTool(legacy, "runs.list")).toEqual({ result: [] });
	const uri = "norn://docs/index";
	expect((await legacy.readResource({ uri })).contents).toEqual(
		(await client.readResource({ uri })).contents,
	);
});

test("duplicate IDs produce diagnostics and block execution", async (context) => {
	const { open, cwd } = await fixture(context);
	await writeFile(
		join(cwd, "broken.ts"),
		'import {workflow} from "@vimhead.dev/norn";import {Type} from "typebox";const step=workflow({name:"dup",entrypoint:{instructions:"Use when testing duplicate ids."},args:Type.Object({}),execute:({run})=>run.complete()});export default [step,step];',
	);
	const client = await open(["./broken.ts"]);
	expect(await callTool(client, "project.inspect")).toMatchObject({
		isComplete: false,
		diagnostics: [{ stage: "duplicate" }],
	});
	await expect(callTool(client, "dup")).rejects.toMatchObject({
		data: {
			code: "NORN_PROJECT_INVALID",
			diagnostics: [{ stage: "duplicate" }],
		},
	});
});

test(
	"a detached workflow survives an MCP server restart, accepts gate input and exposes evidence",
	{ timeout: 90_000 },
	async (context) => {
		const { open, cwd } = await fixture(context);

		await writeFile(
			join(cwd, "gate.ts"),
			`
import { workflow } from "@vimhead.dev/norn";
import { Type } from "typebox";
export default [workflow({
	name: "decide",
	entrypoint: {instructions: "Use when a decision must be confirmed."},
	args: Type.Object({approved:Type.Boolean()}),
	gate: {enabled:true,fields:["approved"],describe:()=>"Confirm approval"},
	execute: ({run,args})=>run.complete({data:args}),
})];`,
		);
		const client = await open(["./gate.ts"]);
		const decide = (await client.listTools()).tools.find(
			(t) => t.name === "decide",
		);
		expect(decide).toMatchObject({
			description: "Use when a decision must be confirmed.",
			inputSchema: {
				type: "object",
				properties: { approved: { type: "boolean" } },
				required: ["approved"],
			},
			outputSchema: { properties: { id: { type: "string" } } },
		});
		expect(await callTool(client, "project.inspect")).toMatchObject({
			isComplete: true,
			workflows: [{ id: "decide", gate: { fields: ["approved"] } }],
		});
		await expect(
			callTool(client, "decide", { approved: "invalid" }),
		).rejects.toBeInstanceOf(ToolError);
		const started = await callTool(client, "decide", { approved: false });
		assert(
			started &&
				typeof started === "object" &&
				"id" in started &&
				typeof started.id === "string",
		);
		const run = started.id;
		await expect(callTool(client, "runs.wait", { run })).resolves.toMatchObject(
			{
				status: "interrupted",
				interruption: { fields: ["approved"] },
			},
		);
		await client.close();
		const next = await connectRuntime({ cwd });
		context.onTestFinished(() => next.close());
		await callTool(next, "runs.resume", { run, args: { approved: true } });

		const completed = {
			id: run,
			status: "completed",
			outcome: { metadata: { data: { approved: true } } },
		};
		expect(await callTool(next, "runs.wait", { run })).toMatchObject(completed);
		expect(
			await Promise.all([
				callTool(next, "runs.inspect", { run }),
				callTool(next, "runs.list"),
				callTool(next, "runs.checkpoints", { run }),
				callTool(next, "runs.metrics", { run }),
				callTool(next, "runs.logs", { run }),
				callTool(next, "runs.prune", {
					deleteRuns: true,
					all: true,
					dryRun: true,
				}),
			]),
		).toMatchObject([
			completed,
			[completed],
			expect.arrayContaining([
				expect.objectContaining({ id: expect.any(String) }),
			]),
			{ status: "completed", workflows: expect.any(Array) },
			expect.any(Array),
			{ dryRun: true, runs: [{ id: run, status: "planned" }] },
		]);
		expect(await callTool(next, "runs.delete", { run })).toMatchObject({
			id: run,
		});
	},
);

test("entrypoints stay fixed until restart, keep their exact arguments and never expose internal steps", async (context) => {
	const { open, cwd } = await fixture(context);

	const writeWorkflow = (entrypoint: boolean, field: string) =>
		writeFile(
			join(cwd, "workflow.ts"),
			`
import {workflowScope} from "@vimhead.dev/norn";
import {Type} from "typebox";
const scope=workflowScope({name:"team"});
export default [scope.workflow({
 name:"review",entrypoint:${entrypoint ? JSON.stringify({ instructions: "Use when reviewing " + field }) : "false"},
 args:Type.Object({
   ${field}:Type.String({description:"Review input"}),
   config:Type.String(),
   args:Type.String(),
   workflowId:Type.String(),
   options:Type.Object({notify:Type.Boolean({default:false})})
 }),
 config:Type.Object({channel:Type.String({default:"normal"})}),
 execute:({run,args,config})=>run.complete({data:{...args,channel:config.channel}})
})];
`,
		);
	await writeWorkflow(true, "base");
	const previous = await open(["./workflow.ts"]);
	expect(
		(await previous.listTools()).tools.find((t) => t.name === "team.review")
			?.description,
	).toBe("Use when reviewing base");
	await writeWorkflow(true, "branch");
	expect(
		(await previous.listTools()).tools.find((t) => t.name === "team.review")
			?.description,
	).toBe("Use when reviewing base");
	const client = await open(["./workflow.ts"]);
	const current = async () =>
		(await client.listTools()).tools.filter((t) => t.name === "team.review");
	expect(await current()).toMatchObject([
		{
			description: "Use when reviewing branch",
			inputSchema: {
				properties: {
					branch: { type: "string" },
					options: { required: [], properties: { notify: { default: false } } },
				},
			},
		},
	]);
	const args = {
		branch: "main",
		config: "review",
		args: "subject",
		workflowId: "sample",
		options: {},
	};
	const result = await client.callTool({
		name: "team.review",
		arguments: args,
		_meta: { "vimhead.dev/config": { "team.review": { channel: "custom" } } },
	});
	expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
	const run = (result.structuredContent as { id: string }).id;
	expect(await callTool(client, "runs.wait", { run })).toMatchObject({
		status: "completed",
		outcome: {
			metadata: {
				data: { ...args, options: { notify: false }, channel: "custom" },
			},
		},
	});
	await writeWorkflow(false, "branch");
	await expect(callTool(client, "team.review", args)).rejects.toMatchObject({
		data: { code: "EXECUTOR_STARTUP_FAILED" },
	});
	expect(await current()).toHaveLength(1);
	const restarted = await open(["./workflow.ts"]);
	expect(
		(await restarted.listTools()).tools.some((t) => t.name === "team.review"),
	).toBe(false);
	expect(await callTool(restarted, "project.inspect")).toMatchObject({
		workflows: [{ id: "team.review", isEntrypoint: false }],
	});
});

test("reserved IDs and non-object input schemas produce diagnostics without disabling management tools", async (context) => {
	const { open, cwd } = await fixture(context);

	await writeFile(
		join(cwd, "invalid.ts"),
		`
import {workflowScope,workflow} from "@vimhead.dev/norn";
import {Type} from "typebox";
const common={entrypoint:{instructions:"Use when exercising collisions."},execute:({run})=>run.complete({})};
export default [
workflowScope({name:"project"}).workflow({...common,name:"inspect",args:Type.Object({})}),
workflow({...common,name:"scalar",args:Type.String()})
];`,
	);
	const client = await open(["./invalid.ts"]);
	expect(
		(await client.listTools()).tools.filter(
			(t) => t.name === "project.inspect",
		),
	).toHaveLength(1);
	expect(await callTool(client, "project.inspect")).toMatchObject({
		isComplete: false,
		diagnostics: [
			{ workflowId: "project.inspect", stage: "schema" },
			{ workflowId: "scalar", stage: "schema" },
		],
	});
});
