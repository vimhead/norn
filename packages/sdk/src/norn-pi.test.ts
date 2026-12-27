import { installedRuntime } from "../../../tests/helpers/mcp.ts";
import { createRunFileCoordinator } from "./internal/file-coordinator.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
	cp,
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Type } from "typebox";
import { test, vi, type TestContext } from "vitest";
import { NornAgentResponseCollector } from "./internal/agent-response-tool.ts";
import { NornAgentRunner } from "./internal/agents.ts";
import { NornRunLogs } from "./internal/logs.ts";
import { NornRunLogger } from "./internal/run-log.ts";

const execute = promisify(execFile);
const packageRoot = fileURLToPath(new URL("../../..", import.meta.url));
const cli = join(packageRoot, "packages/sdk/bin/norn-pi.mjs");

async function createFixture(
	context: TestContext,
	directoryMode: "default" | "override" = "default",
) {
	const root = await mkdtemp(join(tmpdir(), "norn-pi-cli-"));
	context.onTestFinished(() => rm(root, { recursive: true, force: true }));
	const agentDir =
		directoryMode === "default"
			? join(root, ".norn", "agent")
			: join(root, "custom-agent");
	const piAgentDir = join(root, ".pi", "agent");
	const piSettings = JSON.stringify({
		defaultProvider: "outer-harness",
		packages: [],
	});
	const piAuth = JSON.stringify({
		"outer-harness": { type: "api_key", key: "harness-only-test-key" },
	});
	await mkdir(agentDir, { recursive: true });
	await mkdir(piAgentDir, { recursive: true });
	await writeFile(join(piAgentDir, "settings.json"), piSettings);
	await writeFile(join(piAgentDir, "auth.json"), piAuth, { mode: 0o600 });
	const env = {
		PATH: process.env.PATH,
		SystemRoot: process.env.SystemRoot,
		HOME: root,
		USERPROFILE: root,
		NORN_AGENT_DIR: directoryMode === "override" ? agentDir : undefined,
		PI_CODING_AGENT_DIR: piAgentDir,
		PI_PACKAGE_DIR: "/unrelated-pi",
		PI_OFFLINE: "1",
		PI_SKIP_VERSION_CHECK: "1",
	};
	const invoke = (args: string[], stdin = "") => {
		const execution = execute(process.execPath, [cli, ...args], {
			cwd: root,
			env,
			timeout: 30_000,
			maxBuffer: 2 * 1024 * 1024,
		});
		execution.child.stdin?.end(stdin);
		return execution;
	};
	const assertPiConfigurationUnchanged = async () => {
		assert.equal(
			await readFile(join(piAgentDir, "settings.json"), "utf8"),
			piSettings,
		);
		assert.equal(await readFile(join(piAgentDir, "auth.json"), "utf8"), piAuth);
	};
	return {
		root,
		agentDir,
		piAgentDir,
		env,
		invoke,
		assertPiConfigurationUnchanged,
	};
}

test(
	"Pi arguments, help, version and failures are forwarded without a project",
	{ timeout: 30_000 },
	async (context) => {
		const fixture = await createFixture(context);
		const piManifest = JSON.parse(
			await readFile(
				join(
					packageRoot,
					"node_modules/@earendil-works/pi-coding-agent/package.json",
				),
				"utf8",
			),
		);
		assert.equal(
			(await fixture.invoke(["--version"])).stdout.trim(),
			piManifest.version,
		);
		assert.match(
			(await fixture.invoke(["--help"])).stdout,
			/pi - AI coding assistant/,
		);

		await assert.rejects(fixture.invoke(["install"]), (error) => {
			assert.equal((error as { code: number }).code, 1);
			assert.equal((error as { stdout: string }).stdout, "");
			assert.match(
				(error as { stderr: string }).stderr,
				/Missing install source/,
			);
			return true;
		});
	},
);

test(
	"source CLI loads Codex OAuth through its login method prompt without authorization",
	{ timeout: 30_000 },
	async (context) => {
		const fixture = await createFixture(context);
		const result = await fixture.invoke([
			"--extension",
			join(packageRoot, "tests/fixtures/pi-oauth-probe.ts"),
			"--list-models",
			"openai-codex",
		]);
		assert.match(
			result.stdout,
			/Codex OAuth login reached method selection/,
			result.stderr,
		);
	},
);

test.for(["default", "override"] as const)(
	"norn-pi and SDK workers use their own %s directory without inheriting or modifying Pi credentials",
	{ timeout: 60_000 },
	async (directoryMode, context) => {
		const fixture = await createFixture(context, directoryMode);
		const providerPath = join(fixture.root, "provider with spaces");
		await cp(join(packageRoot, "tests/fixtures/pi-provider"), providerPath, {
			recursive: true,
		});
		await fixture.invoke(["install", providerPath]);
		const settingsPath = join(fixture.agentDir, "settings.json");
		const settings = JSON.parse(await readFile(settingsPath, "utf8"));
		assert.equal(
			await realpath(join(fixture.agentDir, settings.packages[0])),
			await realpath(providerPath),
		);
		await writeFile(
			settingsPath,
			JSON.stringify({
				...settings,
				defaultProvider: "norn-offline",
				defaultModel: "fixture",
				retry: { enabled: false },
				compaction: { enabled: false },
			}),
		);
		await writeFile(
			join(fixture.agentDir, "auth.json"),
			JSON.stringify({
				"norn-offline": { type: "api_key", key: "offline-test-key" },
			}),
			{ mode: 0o600 },
		);
		assert.match(
			(await fixture.invoke(["--list-models", "norn-offline"])).stdout,
			/fixture/,
		);
		const prompt = 'literal --help && echo "not a shell"';
		const response = JSON.parse(
			(await fixture.invoke(["--no-session", "-p", prompt])).stdout,
		);
		assert.equal(response.prompt, prompt);
		assert.equal(await realpath(response.cwd), await realpath(fixture.root));
		assert.ok(
			(
				await readFile(join(response.docs, "custom-provider.md"), "utf8")
			).includes("pi.registerProvider"),
		);
		const piped = JSON.parse(
			(await fixture.invoke(["--no-session", "-p"], prompt)).stdout,
		);
		assert.equal(piped.prompt, prompt);
		const events = (
			await fixture.invoke(["--no-session", "--mode", "json", "-p", prompt])
		).stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.ok(
			events.some(
				(event) =>
					event.type === "message_end" && event.message.role === "assistant",
			),
		);

		context.onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		vi.stubEnv("PI_OFFLINE", "1");
		vi.stubEnv("HOME", fixture.root);
		vi.stubEnv("USERPROFILE", fixture.root);
		vi.stubEnv("NORN_AGENT_DIR", fixture.env.NORN_AGENT_DIR);
		vi.stubEnv("PI_CODING_AGENT_DIR", fixture.piAgentDir);
		const files = createRunFileCoordinator(fixture.root);
		const runner = new NornAgentRunner({
			id: "provider-worker",
			runRoot: fixture.root,
			logs: new NornRunLogs(join(fixture.root, "logs"), files),
			logger: new NornRunLogger({
				manifestPath: join(fixture.root, "manifest.json"),
				files,
				manifest: {
					id: "provider-worker",
					name: "provider-worker",
					workflowId: "test.worker",
					runRoot: fixture.root,
					workspace: fixture.root,
					initialCwd: fixture.root,
					startedAt: new Date().toISOString(),
				},
			}),
			responseCollector: new NornAgentResponseCollector(),
		});
		assert.deepEqual(
			await runner.prompt({
				label: "worker",
				cwd: fixture.root,
				models: [{ provider: "norn-offline", id: "fixture" }],
				tools: [],
				prompt: "Return ok",
				response: Type.Object({ ok: Type.Boolean() }),
				maxAttempts: 1,
			}),
			{ ok: true },
		);
		assert.equal(process.env.PI_CODING_AGENT_DIR, fixture.piAgentDir);
		assert.equal(process.env.NORN_AGENT_DIR, fixture.env.NORN_AGENT_DIR);
		const call = installedRuntime({
			cwd: fixture.root,
			env: fixture.env,
			args: [join(packageRoot, "tests/fixtures/pi-worker-project/app.ts")],
		});
		const started = await call("provider.check");
		const finished = await call("runs.wait", { run: started.id });
		assert.equal(finished.status, "completed", JSON.stringify(finished.failed));
		assert.deepEqual(
			JSON.parse(
				await readFile(join(finished.paths.workspace, "result.json"), "utf8"),
			),
			{ ok: true },
		);
		await fixture.invoke(["remove", providerPath]);
		assert.deepEqual(
			JSON.parse(await readFile(settingsPath, "utf8")).packages,
			[],
		);
		const credentials = JSON.parse(
			await readFile(join(fixture.agentDir, "auth.json"), "utf8"),
		);
		assert.deepEqual(Object.keys(credentials), ["norn-offline"]);
		await fixture.assertPiConfigurationUnchanged();
	},
);
