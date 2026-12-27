import {
	installedRuntime,
	callTool,
	withRuntime,
	writeExampleFromResources,
} from "../tests/helpers/mcp.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
	access,
	chmod,
	symlink,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "vitest";
import { packReleasePackages } from "./release-packages.ts";

const execute = promisify(execFile);
const workspaceRoot = fileURLToPath(new URL("..", import.meta.url));

test(
	"real npm tarballs provide public imports, exact dependencies, offline docs and independent host adapters outside the checkout",
	{ timeout: 240_000 },
	async (context) => {
		const root = await mkdtemp(join(tmpdir(), "norn-packages-"));
		context.onTestFinished(() => rm(root, { recursive: true, force: true }));
		const tarballs = join(root, "tarballs");
		const packages = await packReleasePackages({
			workspaceRoot,
			outputDirectory: tarballs,
		});
		assert.deepEqual(
			packages.map((pkg) => pkg.name),
			[
				"@vimhead.dev/norn",
				"@vimhead.dev/pi-norn",
				"@vimhead.dev/claude-norn",
				"@vimhead.dev/codex-norn",
				"@vimhead.dev/cursor-norn",
			],
		);
		const consumer = join(root, "consumer");
		await mkdir(consumer);
		await writeFile(
			join(consumer, "package.json"),
			JSON.stringify({ private: true, type: "module" }),
		);
		await execute(
			"npm",
			[
				"install",
				"--ignore-scripts",
				"--no-audit",
				"--no-fund",
				...packages.map((pkg) => join(tarballs, pkg.filename)),
				"@types/node@26.2.0",
			],
			{ cwd: consumer, timeout: 180_000, maxBuffer: 2 * 1024 * 1024 },
		);
		for (const { name } of packages) {
			const packageRoot = join(consumer, "node_modules", name);
			assert.equal((await lstat(packageRoot)).isSymbolicLink(), false);
			const manifest = JSON.parse(
				await readFile(join(packageRoot, "package.json"), "utf8"),
			);
			for (const section of [
				manifest.dependencies,
				manifest.optionalDependencies,
				manifest.peerDependencies,
			]) {
				assert.equal(section?.["@vimhead.dev/norn-core"], undefined);
			}
			for (const file of await readdir(join(packageRoot, "dist"), {
				recursive: true,
			})) {
				if (!/\.(?:js|ts)$/.test(file)) continue;
				const content = await readFile(join(packageRoot, "dist", file), "utf8");
				assert.ok(
					!content.includes("@vimhead.dev/norn-core"),
					`${manifest.name}: private dependency escaped into ${file}`,
				);
			}
		}
		await writeFile(
			join(consumer, "app.ts"),
			'import {serve} from "@vimhead.dev/norn/mcp"; await serve({name:"docs",workflows:[]});',
		);
		const environment = {
			...process.env,
			NORN_AGENT_DIR: join(root, "agent"),
			PI_OFFLINE: "1",
			PI_SKIP_VERSION_CHECK: "1",
			NODE_PATH: "",
		};
		const options = {
			command: process.execPath,
			args: ["app.ts"],
			env: environment,
			cwd: consumer,
		};
		const invoke = installedRuntime(options);
		assert.match(
			(
				await execute(
					join(consumer, "node_modules/.bin/norn-pi"),
					["--version"],
					{ cwd: consumer, env: environment },
				)
			).stdout,
			/\d+\.\d+/,
		);
		assert.equal(
			(await invoke("runtime.inspect")).version,
			packages[0].version,
		);
		const invocation = [
			process.execPath,
			join(await realpath(consumer), "app.ts"),
		];
		const workflowRoot = join(consumer, "minimal-workflow");
		const continuationRoot = join(consumer, "caller-selected-continuation");
		await withRuntime(options, async (client) => {
			const { resources } = await client.listResources();
			const examples = resources
				.filter(
					({ uri }) =>
						uri.startsWith("norn://examples/") && uri.endsWith("/README.md"),
				)
				.map(({ uri }) => uri.split("/")[3]);
			assert.equal(examples.length, 8);
			for (const example of examples) {
				const destination = join(consumer, example);
				await writeExampleFromResources({ client, example, destination });
				const registration = await invoke("project.inspect", {}, destination);
				assert.equal(registration.project.name, example);
				assert.equal(
					registration.isComplete,
					true,
					JSON.stringify(registration.diagnostics),
				);
				assert.ok(
					registration.workflows.some((workflow) => workflow.isEntrypoint),
				);
			}
		});
		await writeFile(
			join(consumer, "consumer.ts"),
			`
import { registerNorn } from "@vimhead.dev/pi-norn";
import { sessionStart as claude } from "@vimhead.dev/claude-norn";
import { sessionStart as codex } from "@vimhead.dev/codex-norn";
import { sessionStart as cursor } from "@vimhead.dev/cursor-norn";
declare const pi: Parameters<typeof registerNorn>[0];
const binding = {name:"fixture",command:"node",args:["app.ts"],env:{MODE:"dev"}} as const;
registerNorn(pi,binding);
for(const start of [claude,codex,cursor]) void start(binding);
import { workflow, workflowScope, workflowRefSchema, type NornRun, type NornAgents, type NornCommands, type NornLogs } from "@vimhead.dev/norn";
import { Type } from "typebox";
declare const run: NornRun;
const manifestScope = workflowScope({ name: "consumer", config: Type.Object({ label: Type.String() }) });
const manifest_test = manifestScope.workflow({
name: "test",
entrypoint: { instructions: "Exercise package types." },
args: Type.Object({
    count: Type.Decode(Type.String(), text => Number(text)),
    next: workflowRefSchema({ args: Type.Object({ report: Type.String() }) }),
  }),
async execute({ args, scope, paths, agents, commands, logs, run }) {
  const capabilities: [NornAgents, NornCommands, NornLogs] = [agents, commands, logs];
  const project: string = paths.project;
  const workspace: string = paths.workspace;
  const count: number = args.count;
  const label: string = scope.config.label;
  return args.next({ report: label + String(count) });
}
});
const plugin = [manifest_test];
manifest_test({ count: "1", next: "consumer.test" });
run.next("consumer.test", { count: "1", next: "consumer.test" });
// @ts-expect-error Dynamic calls accept IDs, not declarations.
run.next(manifest_test, {});
// @ts-expect-error Callers supply encoded inputs, not decoded values.
manifest_test({ count: 1, next: "consumer.test" });
workflow({ name: "standalone", entrypoint: false, args: Type.Object({}), execute(context) {
  // @ts-expect-error Standalone workflows do not have a scope.
  context.scope;
  const project: string = context.paths.project;
  const workspace: string = context.paths.workspace;
  // @ts-expect-error Commands require cwd.
  context.commands.run({ label: "check", command: ["pwd"] });
  // @ts-expect-error Agent sessions require cwd.
  context.agents.createSession({ label: "check", models: [{ provider: "test", id: "test" }] });
  return context.run.complete();
} });
import {serve} from "@vimhead.dev/norn/mcp";
import {runApplication,type NornApplication} from "@vimhead.dev/norn/runtime";
const application={name:"consumer",workflows:plugin} satisfies NornApplication;
void serve(application);
void runApplication(application, async runtime=>{
 const runs = await runtime.listRuns();
 const id:string=runs[0].id;
 const inspection = runtime.inspection;
 const name:string=inspection.project.name;
 await runtime.waitRun({run:id});
});
`,
		);
		await writeFile(
			join(consumer, "tsconfig.json"),
			JSON.stringify({
				compilerOptions: {
					target: "ES2022",
					module: "NodeNext",
					moduleResolution: "NodeNext",
					strict: true,
					noEmit: true,
					skipLibCheck: true,
				},
				include: ["consumer.ts"],
			}),
		);
		await execute(
			process.execPath,
			[
				join(workspaceRoot, "node_modules/typescript/bin/tsc"),
				"--project",
				join(consumer, "tsconfig.json"),
			],
			{ cwd: consumer, timeout: 30_000 },
		);
		await writeFile(
			join(workflowRoot, "package.json"),
			JSON.stringify({
				private: true,
				type: "module",
				scripts: { launch: "node app.ts" },
			}),
		);
		const bin = join(consumer, "node_modules/.bin/greetings");
		const application = join(workflowRoot, "greetings.mjs");
		await writeFile(application, '#!/usr/bin/env node\nimport "./app.ts";\n');
		await chmod(application, 0o755);
		await symlink(application, bin);
		for (const launcher of [
			{ name: "consumer-bin", executable: bin, args: [] },
			{
				name: "node-flags",
				executable: process.execPath,
				args: ["--enable-source-maps", "app.ts", "extra"],
			},
			{
				name: "npm-run",
				executable: "npm",
				args: ["run", "--silent", "launch"],
			},
			{
				name: "bun",
				executable: join(workspaceRoot, "node_modules/.bin/bun"),
				args: ["app.ts"],
			},
		]) {
			const started = (await withRuntime(
				{
					command: launcher.executable,
					args: launcher.args,
					cwd: workflowRoot,
					env: environment,
				},
				(client) => callTool(client, "greet", { name: launcher.name }),
			)) as { path: string; id: string };
			await access(join(started.path, "current/manifest.json"));
			const finished = await invoke(
				"runs.wait",
				{ run: started.id },
				workflowRoot,
			);
			assert.equal(finished.status, "completed", JSON.stringify(finished));
			assert.equal(
				await readFile(join(finished.paths.workspace, "greeting.txt"), "utf8"),
				`Hello, ${launcher.name}!\n`,
			);
		}
		const input = JSON.parse(
			await readFile(join(continuationRoot, "input.json"), "utf8"),
		);
		const continued = await invoke(
			"greetingProducer.write",
			input,
			continuationRoot,
		);
		const delivered = await invoke(
			"runs.wait",
			{ run: continued.id },
			continuationRoot,
		);
		assert.equal(delivered.status, "completed", JSON.stringify(delivered));
		assert.equal(delivered.outcome?.workflowId, "greetingConsumer.saveJson");
		const deliveryPath = delivered.outcome?.metadata?.data?.deliveryPath;
		assert.ok(typeof deliveryPath === "string");
		assert.deepEqual(
			JSON.parse(
				await readFile(join(delivered.paths.workspace, deliveryPath), "utf8"),
			),
			{
				batchId: "batch-17",
				summary: "Greeting prepared for Ada.",
				greeting: "Hello, Ada!",
			},
		);
		const binding = {
			name: "docs",
			command: invocation[0],
			args: invocation.slice(1),
		};
		const extensionDirectory = join(root, "outer-agent/extensions");
		await mkdir(extensionDirectory, { recursive: true });
		await symlink(
			join(consumer, "node_modules"),
			join(root, "outer-agent/node_modules"),
			"junction",
		);
		await writeFile(
			join(extensionDirectory, "bound.ts"),
			`import {registerNorn} from "@vimhead.dev/pi-norn";export default pi=>registerNorn(pi,${JSON.stringify(binding)});`,
		);
		const smoke = `
import assert from "node:assert/strict";
import {registerNorn} from "@vimhead.dev/pi-norn";
import { workflow, workflowScope } from "@vimhead.dev/norn";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
assert.equal(typeof workflow, "function");
assert.equal(typeof workflowScope, "function");
const loader = new DefaultResourceLoader({ cwd: process.cwd(), agentDir: ${JSON.stringify(join(root, "outer-agent"))}, settingsManager: SettingsManager.inMemory() });
await loader.reload();
assert.deepEqual(loader.getExtensions().errors, []);
assert.ok(loader.getExtensions().extensions.some(extension => extension.path.endsWith("bound.ts")));
const handlers = new Map();
const warnings = [];
const registered=[];
registerNorn({
  getMcpServers(){return [];},
  registerMcpServer(name,config){registered.push({name,config})},
  on(name, handler) { handlers.set(name, handler); },
  getAllTools() { return []; },
},${JSON.stringify(binding)});
process.env.PATH = "";
const adapterContext = { cwd: process.cwd(), isProjectTrusted: () => true, ui: { notify(message) { warnings.push(message); } } };
await handlers.get("session_start")({}, adapterContext);
assert.deepEqual(warnings, []);
assert.equal(registered.length,1);
assert.equal(registered[0].name,"docs");
assert.deepEqual([registered[0].config.command,...registered[0].config.args],${JSON.stringify(invocation)});
const deliveredIntro = handlers.get("before_agent_start")({ systemPrompt: "Custom prompt" }, adapterContext).systemPrompt;
assert.ok(deliveredIntro.startsWith("Custom prompt"));
assert.ok(deliveredIntro.includes("norn://docs/index"));
assert.ok(deliveredIntro.includes(${JSON.stringify(packages[0].version)}));
console.log("packed Pi integration verified");
`;
		const result = await execute(
			process.execPath,
			["--input-type=module", "--eval", smoke],
			{ cwd: consumer, env: environment, timeout: 60_000 },
		);
		assert.match(result.stdout, /packed Pi integration verified/);
		for (const host of ["claude", "codex", "cursor"]) {
			const hook = `import {sessionStart} from "@vimhead.dev/${host}-norn";await sessionStart(${JSON.stringify({ ...binding, args: [join(workflowRoot, "app.ts")] })});`;
			const processResult = execute(
				process.execPath,
				["--input-type=module", "--eval", hook],
				{ cwd: consumer, env: environment },
			);
			processResult.child.stdin!.end(
				JSON.stringify({
					hook_event_name: host === "cursor" ? "sessionStart" : "SessionStart",
					cwd: consumer,
					source: "startup",
				}),
			);
			const response = JSON.parse((await processResult).stdout);
			const prompt =
				host === "cursor"
					? response.additional_context
					: response.hookSpecificOutput.additionalContext;
			assert.match(prompt, /<id>greet<\/id>/);
			assert.match(prompt, /norn:\/\/docs\/index/);
		}
	},
);
