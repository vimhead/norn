import assert from "node:assert/strict";
import {
	mkdtemp,
	readFile,
	readdir,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { Type } from "typebox";
import { test, type TestContext } from "vitest";
import {
	workflow,
	workflowScope,
	type NornWorkflowPaths,
	type NornWorkflowContext,
} from "@vimhead.dev/norn";
import { NornEngine } from "./engine.ts";

async function createDirectory(context: TestContext) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "norn-paths-")));
	context.onTestFinished(() => rm(root, { recursive: true, force: true }));
	return root;
}

test("standalone execution, scoped gates, and resumed execution share absolute paths with distinct rollback behavior", async (context) => {
	const project = await createDirectory(context);
	await writeFile(join(project, "source.txt"), "original project");
	const expectedPaths: NornWorkflowPaths = {
		project,
		workspace: join(project, ".norn/test/runs/paths/current/workspace"),
	};
	let firstExecution:
		| Pick<NornWorkflowContext, "agents" | "commands" | "logs" | "run">
		| undefined;
	const scope = workflowScope({ name: "paths" });
	const finish = scope.workflow({
		name: "finish",
		entrypoint: false,
		args: Type.Object({}),
		gate: {
			enabled: true,
			async describe({ scope, paths, agents, commands, logs, run }) {
				assert.equal(scope.id, "paths");
				assert.deepEqual(paths, expectedPaths);
				assert.ok(firstExecution);
				assert.strictEqual(agents, firstExecution.agents);
				assert.strictEqual(commands, firstExecution.commands);
				assert.strictEqual(logs, firstExecution.logs);
				assert.strictEqual(run, firstExecution.run);
				const evidence = await commands.run({
					label: "gate-evidence",
					cwd: paths.workspace,
					command: [
						process.execPath,
						"-e",
						'process.stdout.write("Ready for review")',
					],
				});
				assert.equal(evidence.exitCode, 0);
				assert.equal(await logs.read(evidence.stdoutLog), "Ready for review");
				return JSON.stringify(paths);
			},
		},
		async execute({ paths, agents, commands, logs, run }) {
			assert.deepEqual(Object.keys(run).sort(), [
				"complete",
				"fail",
				"id",
				"next",
			]);
			assert.equal(typeof agents.createSession, "function");
			assert.equal(typeof agents.prompt, "function");
			assert.equal(typeof commands.run, "function");
			assert.equal(typeof logs.read, "function");
			assert.equal(run.id, "paths");
			assert.deepEqual(paths, expectedPaths);
			await writeFile(join(paths.project, "source.txt"), "changed project");
			await writeFile(join(paths.workspace, "work.txt"), "changed workspace");
			await writeFile(
				join(paths.workspace, "new.txt"),
				"created after checkpoint",
			);
			return run.complete();
		},
	});
	const start = workflow({
		name: "start",
		entrypoint: false,
		args: Type.Object({}),
		async execute(context) {
			firstExecution = context;
			const { paths } = context;
			assert.deepEqual(paths, expectedPaths);
			assert.ok(isAbsolute(paths.project) && isAbsolute(paths.workspace));
			assert.deepEqual(await readdir(paths.workspace), []);
			await writeFile(
				join(paths.workspace, "work.txt"),
				"checkpoint workspace",
			);
			return finish({});
		},
	});
	const engine = new NornEngine({
		cwd: relative(process.cwd(), project),
		runsRoot: join(project, ".norn/test/runs"),
		gateMode: "pause",
	});
	engine.registerWorkflows([start, finish]);
	const interrupted = await engine.runWorkflow(start, {}, { id: "paths" });
	assert.equal(interrupted.status, "interrupted");
	assert.deepEqual(
		JSON.parse(interrupted.interruption.description),
		expectedPaths,
	);
	const runRoot = join(project, ".norn/test/runs/paths");
	const checkpoints = await engine.listRunCheckpoints(runRoot);
	const checkpoint = checkpoints.at(-1)!;
	const reopened = new NornEngine({
		runsRoot: join(project, ".norn/test/runs"),
		cwd: project,
		gateMode: "pause",
	});
	reopened.registerWorkflows([start, finish]);
	assert.equal(
		(await reopened.resumeWorkflow(runRoot, {})).status,
		"completed",
	);
	assert.equal(
		await readFile(join(expectedPaths.workspace, "work.txt"), "utf8"),
		"changed workspace",
	);
	assert.equal(
		(await reopened.rollbackRun(runRoot, checkpoint.id)).status,
		"interrupted",
	);
	assert.equal(
		await readFile(join(expectedPaths.workspace, "work.txt"), "utf8"),
		"checkpoint workspace",
	);
	await assert.rejects(readFile(join(expectedPaths.workspace, "new.txt")), {
		code: "ENOENT",
	});
	assert.equal(
		await readFile(join(project, "source.txt"), "utf8"),
		"changed project",
	);
	assert.equal(
		(await reopened.resumeWorkflow(runRoot, {})).status,
		"completed",
	);
});

test("one workflow chooses project, run, and external command directories explicitly", async (context) => {
	const project = await createDirectory(context);
	const external = await createDirectory(context);
	const check = workflow({
		name: "directories",
		entrypoint: false,
		args: Type.Object({}),
		async execute({ paths, commands, logs, run }) {
			for (const cwd of [paths.project, paths.workspace, external]) {
				const result = await commands.run({
					label: "pwd",
					cwd,
					command: [
						process.execPath,
						"-e",
						"process.stdout.write(process.cwd())",
					],
				});
				assert.equal(result.exitCode, 0);
				assert.equal(result.cwd, cwd);
				assert.equal(result.stdoutTail, cwd);
				assert.equal(await logs.read(result.stdoutLog), cwd);
			}
			return run.complete();
		},
	});
	const engine = new NornEngine({
		runsRoot: join(project, ".norn/test/runs"),
		cwd: project,
	});
	engine.registerWorkflows([check]);
	assert.equal(
		(await engine.runWorkflow(check, {}, undefined)).status,
		"completed",
	);
});

test("commands and agents reject missing or relative cwd rather than selecting an implicit directory", async (context) => {
	const project = await createDirectory(context);
	const check = workflow({
		name: "explicit-cwd",
		entrypoint: false,
		args: Type.Object({}),
		async execute({ agents, commands, run }) {
			for (const cwd of [undefined, "", ".", "../other"]) {
				await assert.rejects(
					Reflect.apply(commands.run, undefined, [
						{ label: "invalid", cwd, command: [process.execPath, "--version"] },
					]),
					/cwd.*must be an absolute path/,
				);
				await assert.rejects(
					Reflect.apply(agents.createSession, undefined, [
						{
							label: "invalid",
							cwd,
							models: [{ provider: "test", id: "test" }],
						},
					]),
					/cwd.*must be an absolute path/,
				);
			}
			return run.complete();
		},
	});
	const engine = new NornEngine({
		runsRoot: join(project, ".norn/test/runs"),
		cwd: project,
	});
	engine.registerWorkflows([check]);
	assert.equal(
		(await engine.runWorkflow(check, {}, undefined)).status,
		"completed",
	);
});
