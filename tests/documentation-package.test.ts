import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
	access,
	cp,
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
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "vitest";
import { packReleasePackages } from "../scripts/release-packages.ts";

const execute = promisify(execFile);
const workspaceRoot = fileURLToPath(new URL("..", import.meta.url));

test(
	"real npm tarballs provide public imports, exact dependencies, offline docs and an independent Pi adapter outside the checkout",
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
			["@vimhead.dev/norn", "@vimhead.dev/norn-cli", "@vimhead.dev/pi-norn"],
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
		const runtimeRoot = join(consumer, "node_modules/@vimhead.dev/norn-cli");
		const adapterRoot = join(consumer, "node_modules/@vimhead.dev/pi-norn");
		const libraryRoot = join(consumer, "node_modules/@vimhead.dev/norn");
		for (const packageRoot of [runtimeRoot, adapterRoot, libraryRoot]) {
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
		const manifest = JSON.parse(
			await readFile(join(runtimeRoot, "package.json"), "utf8"),
		);
		assert.equal(
			manifest.dependencies["@vimhead.dev/norn"],
			packages[0].version,
		);
		const adapterManifest = JSON.parse(
			await readFile(join(adapterRoot, "package.json"), "utf8"),
		);
		assert.deepEqual(adapterManifest.pi.extensions, ["./dist/index.js"]);
		assert.equal(adapterManifest.dependencies, undefined);
		const cli = join(runtimeRoot, "bin/norn.mjs");
		const cacheRoot = join(root, "unused-cache");
		const environment = {
			...process.env,
			NORN_AGENT_DIR: join(root, "agent"),
			NORN_DOCS_CACHE_DIR: cacheRoot,
			PI_OFFLINE: "1",
			PI_SKIP_VERSION_CHECK: "1",
			NODE_PATH: "",
		};
		const invoke = async (args: readonly string[]) =>
			JSON.parse(
				(
					await execute(process.execPath, [cli, ...args], {
						cwd: consumer,
						env: environment,
						timeout: 30_000,
					})
				).stdout,
			);
		const documentation = (await invoke(["docs", "inspect"])).documentation;
		const canonicalRuntime = await realpath(runtimeRoot);
		assert.equal(documentation.storage, "installation");
		assert.equal(documentation.version, packages[0].version);
		assert.equal(documentation.paths.root, join(canonicalRuntime, "assets"));
		assert.equal(
			documentation.paths.index,
			join(canonicalRuntime, "assets/docs/README.md"),
		);
		for (const path of await readdir(documentation.paths.root, {
			recursive: true,
		})) {
			if (!path.endsWith(".md")) continue;
			const content = await readFile(
				join(documentation.paths.root, path),
				"utf8",
			);
			for (const match of content.matchAll(/\]\(([^)]+)\)/g)) {
				const link = match[1].split("#")[0];
				if (link && !/^[a-z]+:/i.test(link))
					await access(
						resolve(dirname(join(documentation.paths.root, path)), link),
					);
			}
		}
		const { intro } = await invoke(["docs", "intro"]);
		const invocation = JSON.parse(intro.match(/^Runtime argv .*: (.+)$/m)[1]);
		assert.deepEqual(invocation, [
			process.execPath,
			join(canonicalRuntime, "bin/norn.mjs"),
		]);
		assert.ok(intro.includes(JSON.stringify(documentation.paths.index)));
		await assert.rejects(access(cacheRoot), { code: "ENOENT" });
		await writeFile(
			join(consumer, "consumer.ts"),
			`
import { workflow, workflowScope, workflowRefSchema, type NornRun, type NornAgents, type NornCommands, type NornLogs } from "@vimhead.dev/norn";
import { createNornClient } from "@vimhead.dev/norn-cli/client";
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
const client = createNornClient({ spawnCwd: process.cwd() });
void [plugin, client];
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
		await cp(
			join(documentation.paths.examples, "minimal-workflow"),
			join(consumer, "workflow"),
			{ recursive: true },
		);
		const workflowRoot = join(consumer, "workflow");
		await writeFile(
			join(workflowRoot, "package.json"),
			JSON.stringify({
				private: true,
				scripts: { launch: "norn runs start greet" },
			}),
		);
		for (const launcher of [
			{
				name: "npm-bin",
				executable: join(consumer, "node_modules/.bin/norn"),
				args: ["runs", "start", "greet"],
			},
			{
				name: "npm-run",
				executable: "npm",
				args: ["run", "--silent", "launch"],
			},
			{
				name: "direct-mjs",
				executable: process.execPath,
				args: [cli, "runs", "start", "greet"],
			},
		]) {
			const stdout = await new Promise<string>((resolveLaunch, reject) => {
				const child = execFile(
					launcher.executable,
					launcher.args,
					{ cwd: workflowRoot, env: environment, timeout: 15000 },
					(error, stdout, stderr) => {
						if (error)
							reject(
								new Error(`${launcher.name}: ${stderr || stdout}`, {
									cause: error,
								}),
							);
						else resolveLaunch(stdout);
					},
				);
				child.stdin!.end(JSON.stringify({ args: { name: launcher.name } }));
			});
			const started = JSON.parse(stdout).run;
			await access(join(started.path, "current/manifest.json"));
			const waited = await execute(
				process.execPath,
				[cli, "runs", "wait", started.id],
				{ cwd: workflowRoot, env: environment, timeout: 15000 },
			);
			const finished = JSON.parse(waited.stdout).run;
			assert.equal(finished.status, "completed", waited.stdout);
			assert.equal(
				await readFile(join(finished.paths.workspace, "greeting.txt"), "utf8"),
				`Hello, ${launcher.name}!\n`,
			);
		}
		await cp(
			join(documentation.paths.examples, "caller-selected-continuation"),
			join(consumer, "continuation"),
			{ recursive: true },
		);
		await writeFile(
			join(root, ".nornrc.json"),
			JSON.stringify({ runtime: { packageRoot: "./consumer" } }),
		);
		const smoke = `
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import adapter from "./node_modules/@vimhead.dev/pi-norn/dist/index.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { workflow, workflowScope } from "@vimhead.dev/norn";
import { createNornClient } from "@vimhead.dev/norn-cli/client";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
assert.equal(typeof workflow, "function");
assert.equal(typeof workflowScope, "function");
const client = createNornClient({ spawnCwd: join(process.cwd(), "workflow") });
const started = await client.runs.start({ workflowId: "greet", args: { name: "Packed" } });
const finished = await client.runs.wait(started.id);
assert.equal(finished.status, "completed", JSON.stringify(finished));
assert.equal(await readFile(join(finished.paths.workspace, finished.outcome.metadata.data.greetingPath), "utf8"), "Hello, Packed!\\n");
const continuation = createNornClient({ spawnCwd: join(process.cwd(), "continuation") });
const input = JSON.parse(await readFile(join(process.cwd(), "continuation/input.json"), "utf8"));
const continued = await continuation.runs.start({ workflowId: "greetingProducer.write", args: input.args });
const delivered = await continuation.runs.wait(continued.id);
assert.equal(delivered.status, "completed", JSON.stringify(delivered));
assert.equal(delivered.outcome.workflowId, "greetingConsumer.saveJson");
assert.deepEqual(JSON.parse(await readFile(join(delivered.paths.workspace, delivered.outcome.metadata.data.deliveryPath), "utf8")), {
  batchId: "batch-17", summary: "Greeting prepared for Ada.", greeting: "Hello, Ada!",
});
const loader = new DefaultResourceLoader({ cwd: process.cwd(), agentDir: ${JSON.stringify(join(root, "outer-agent"))}, settingsManager: SettingsManager.inMemory({ packages: [${JSON.stringify(adapterRoot)}] }) });
await loader.reload();
assert.deepEqual(loader.getExtensions().errors, []);
assert.ok(loader.getExtensions().extensions.some(extension => extension.path.endsWith("pi-norn/dist/index.js")));
const handlers = new Map();
const execute = promisify(execFile);
const warnings = [];
const calls = [];
adapter({
  registerFlag() {},
  on(name, handler) { handlers.set(name, handler); },
  getAllTools() { return []; },
  getFlag() { return undefined; },
  async exec(executable, args, options) {
    calls.push([executable, args, options.cwd]);
    const result = await execute(executable, args, options);
    return { ...result, code: 0, killed: false };
  },
});
process.env.PATH = "";
const adapterContext = { cwd: process.cwd(), isProjectTrusted: () => true, ui: { notify(message) { warnings.push(message); } } };
await handlers.get("session_start")({}, adapterContext);
assert.deepEqual(warnings, []);
assert.deepEqual(calls.map(call => call[1].slice(-2)), [["docs", "intro"], ["workflows", "intro"]]);
for (const call of calls) {
  assert.equal(call[0], process.execPath);
  assert.equal(call[1][0], ${JSON.stringify(join(canonicalRuntime, "bin/norn.mjs"))});
  assert.equal(call[2], process.cwd());
}
const deliveredIntro = handlers.get("before_agent_start")({ systemPrompt: "Custom prompt" }, adapterContext).systemPrompt;
assert.ok(deliveredIntro.startsWith("Custom prompt"));
const selectedInvocation = JSON.parse(deliveredIntro.match(/^Runtime argv .*: (.+)$/m)[1]);
assert.deepEqual(selectedInvocation, ${JSON.stringify(invocation)});
const selectedVersion = await execute(selectedInvocation[0], [...selectedInvocation.slice(1), "version"], { cwd: process.cwd() });
assert.ok(selectedVersion.stdout.includes(${JSON.stringify(packages[0].version)}));
console.log("packed library, CLI and Pi adapter verified");
`;
		const result = await execute(
			process.execPath,
			["--input-type=module", "--eval", smoke],
			{ cwd: consumer, env: environment, timeout: 60_000 },
		);
		assert.match(result.stdout, /packed library, CLI and Pi adapter verified/);
	},
);
