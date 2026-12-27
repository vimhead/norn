import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi, type TestContext } from "vitest";
import {
	DefaultResourceLoader,
	ExtensionRunner,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ExtensionUIContext,
	type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { registerNorn } from "./index.ts";
import { AGENT_RESPONSE_TOOL_NAME } from "@vimhead.dev/norn-core/agent-protocol";
import { loadIntroduction } from "@vimhead.dev/norn-core/host-introduction";
vi.mock("@vimhead.dev/norn-core/host-introduction", () => ({
	loadIntroduction: vi.fn(),
}));

type AdapterFixture = {
	cwd: string;
	result: string | Error;
	isProjectTrusted: boolean;
	tools: ToolInfo[];
	servers: Set<string>;
	calls: Parameters<typeof loadIntroduction>[0][];
	warnings: Parameters<ExtensionUIContext["notify"]>[];
	start(): Promise<void>;
	before(systemPrompt: string): Promise<{ systemPrompt: string } | undefined>;
};

async function createAdapterFixture(
	context: TestContext,
	names: string[] = ["work"],
): Promise<AdapterFixture> {
	const cwd = await mkdtemp(join(tmpdir(), "norn-adapter-unit-"));
	context.onTestFinished(() => rm(cwd, { recursive: true, force: true }));
	context.onTestFinished(() => {
		vi.restoreAllMocks();
	});
	let runner: ExtensionRunner;
	const fixture: AdapterFixture = {
		cwd,
		result: "Current Norn introduction",
		isProjectTrusted: true,
		tools: [],
		servers: new Set(),
		calls: [],
		warnings: [],
		start: () => runner.emit({ type: "session_start", reason: "startup" }),
		before: async (systemPrompt) => {
			const result = await runner.emitBeforeAgentStart(
				{ messageType: "user", prompt: "task", images: undefined },
				{
					cwd,
					forceSystemPrompt: systemPrompt,
				},
			);
			const updatedPrompt = result.systemPromptOptions.forceSystemPrompt;
			return updatedPrompt !== undefined && updatedPrompt !== systemPrompt
				? { systemPrompt: updatedPrompt }
				: undefined;
		},
	};
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager: SettingsManager.inMemory(),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		agentsFilesOverride: () => ({ agentsFiles: [] }),
		extensionFactories: [
			{
				name: "norn-adapter",
				factory: (pi) => {
					vi.spyOn(pi, "registerMcpServer").mockImplementation((name) => {
						fixture.servers.add(name);
					});
					vi.spyOn(pi, "unregisterMcpServer").mockImplementation((name) => {
						fixture.servers.delete(name);
					});
					vi.spyOn(pi, "getMcpServers").mockImplementation(() =>
						[...fixture.servers].map((name) => ({
							name,
							config: { command: "node" },
							extensionPath: "existing.ts",
						})),
					);
					vi.spyOn(pi, "getAllTools").mockImplementation(() => fixture.tools);
					vi.mocked(loadIntroduction).mockImplementation(async (server) => {
						fixture.calls.push(server);
						if (fixture.result instanceof Error) throw fixture.result;
						return server.name + ": " + fixture.result;
					});
					for (const name of names)
						registerNorn(pi, {
							name,
							command: process.execPath,
							args: ["app path", "--profile", name],
							env: { TEST: name },
						});
				},
			},
		],
	});
	await loader.reload();
	const loaded = loader.getExtensions();
	assert.deepEqual(loaded.errors, []);

	const models = await ModelRuntime.create({
		authPath: join(cwd, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(cwd, "models-cache.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	runner = new ExtensionRunner(
		loaded.extensions,
		loaded.runtime,
		cwd,
		SessionManager.inMemory(cwd),
		new ModelRegistry(models),
	);
	const createContext = runner.createContext.bind(runner);
	vi.spyOn(runner, "createContext").mockImplementation(() =>
		Object.assign(createContext(), {
			isProjectTrusted: () => fixture.isProjectTrusted,
		}),
	);
	runner.setUIContext({
		...runner.getUIContext(),
		notify: (...args) => {
			fixture.warnings.push(args);
		},
	});

	return fixture;
}

test("each named Pi server contributes once per prompt and refreshes on session start", async (context) => {
	const fixture = await createAdapterFixture(context, ["personal", "work"]);
	await fixture.start();
	assert.deepEqual([...fixture.servers], ["personal", "work"]);
	assert.deepEqual(
		fixture.calls.map((s) => s.args),
		[
			["app path", "--profile", "personal"],
			["app path", "--profile", "work"],
		],
	);
	const first = (await fixture.before("custom"))!.systemPrompt;
	assert.equal(
		first,
		"custom\n\npersonal: Current Norn introduction\n\nwork: Current Norn introduction",
	);
	assert.equal(await fixture.before(first), undefined);
	fixture.result = "updated";
	assert.equal((await fixture.before("custom"))!.systemPrompt, first);
	assert.equal(fixture.calls.length, 2);
	await fixture.start();
	assert.match((await fixture.before("custom"))!.systemPrompt, /work: updated/);
});

test("Pi leaves a server registered by another extension alone", async (context) => {
	const fixture = await createAdapterFixture(context);
	fixture.servers.add("work");
	await fixture.start();
	assert.equal(fixture.calls.length, 0);
	assert.match(fixture.warnings[0][0], /already registered/);
	assert.equal(await fixture.before("custom"), undefined);
	assert.ok(fixture.servers.has("work"));
});

test("Pi refuses untrusted sessions and invalidates a registration when trust is revoked", async (context) => {
	const fixture = await createAdapterFixture(context);
	fixture.isProjectTrusted = false;
	await fixture.start();
	assert.equal(fixture.calls.length, 0);
	assert.equal(fixture.servers.size, 0);
	fixture.isProjectTrusted = true;
	await fixture.start();
	assert.ok(fixture.servers.has("work"));
	fixture.isProjectTrusted = false;
	assert.equal(await fixture.before("custom"), undefined);
	assert.equal(fixture.servers.size, 0);
});

test("even an inactive response tool disqualifies Pi worker sessions", async (context) => {
	const fixture = await createAdapterFixture(context);
	await fixture.start();
	fixture.tools = [{ name: AGENT_RESPONSE_TOOL_NAME } as ToolInfo];
	assert.equal(await fixture.before("custom"), undefined);
	await fixture.start();
	assert.equal(fixture.servers.size, 0);
	assert.equal(fixture.calls.length, 1);
});

test("a failed introduction leaves MCP available for diagnostics, warns once and retries on reload", async (context) => {
	const fixture = await createAdapterFixture(context);
	fixture.result = new Error("secret");
	await fixture.start();
	assert.ok(fixture.servers.has("work"));
	assert.equal(await fixture.before("custom"), undefined);
	assert.equal(fixture.calls.length, 1);
	assert.equal(fixture.warnings.length, 1);
	assert.doesNotMatch(fixture.warnings[0][0], /secret/);
	fixture.result = "recovered";
	await fixture.start();
	assert.match((await fixture.before("custom"))!.systemPrompt, /recovered/);
});
