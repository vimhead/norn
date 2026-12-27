import { execFileSync } from "node:child_process";
import {
	glob,
	mkdir,
	mkdtempDisposable,
	readFile,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, test } from "vitest";

export function binding(name: "norn" | "personal") {
	return {
		name,
		command: process.execPath,
		args: [resolve("tests/fixtures/harness/app.ts"), name],
	};
}

export async function put(path: string, content: string) {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, content);
}

export function hookSettings(
	host: "claude" | "codex",
	server: ReturnType<typeof binding>,
) {
	const script = resolve("packages", host + "-norn/dist/index.js");
	const code = `import {sessionStart} from "${script}"; await sessionStart(${JSON.stringify(server)})`;
	const command = `${process.execPath} --input-type=module -e '${code}'`;
	return JSON.stringify({
		hooks: { SessionStart: [{ hooks: [{ type: "command", command }] }] },
	});
}

export const probe = "NORN_PROBE";
const task = `Please respond to ${probe}.`;

type Session = {
	cwd: string;
	resources: AsyncDisposableStack;
	personal: boolean;
	execute: boolean;
};

type Observation = {
	agent: { prompt(message: string): Promise<unknown> };
	contexts: string[];
};

async function workspace() {
	const directory = await mkdtempDisposable(join(tmpdir(), "norn-harness-"));
	try {
		execFileSync("git", ["init", "-q"], { cwd: directory.path });
		await writeFile(join(directory.path, "norn.workflow"), "greet");
		await writeFile(join(directory.path, "personal.workflow"), "salute");
		return directory;
	} catch (error) {
		await directory[Symbol.asyncDispose]();
		throw error;
	}
}

function expectIntroduction(context: string, workflow: string) {
	expect(context).toMatch(
		/<norn-docs-intro>.*?norn:\/\/docs\/index.*?<\/norn-docs-intro>/s,
	);
	expect(context).toContain("<available_norn_workflows>");
	expect(context).toContain("</available_norn_workflows>");
	expect(context).toContain(`<id>${workflow}</id>`);
	expect(context).toContain("Use when saving a norn greeting.");
}

async function greetings(cwd: string) {
	const output = [];
	for await (const path of glob(".norn/norn/runs/**/greeting.txt", { cwd })) {
		output.push(await readFile(join(cwd, path), "utf8"));
	}
	return output;
}

export function testAdapter(open: (input: Session) => Promise<Observation>) {
	async function firstContext({
		cwd,
		personal,
	}: {
		cwd: string;
		personal: boolean;
	}) {
		await using resources = new AsyncDisposableStack();
		const { agent, contexts } = await open({
			cwd,
			resources,
			personal,
			execute: false,
		});
		await agent.prompt(task);
		expect(
			contexts.length,
			"No model request for the test prompt",
		).toBeGreaterThan(0);
		return contexts[0];
	}

	test("delivers live documentation and workflows on the first inference", async () => {
		await using directory = await workspace();
		expectIntroduction(
			await firstContext({ cwd: directory.path, personal: false }),
			"greet",
		);
	});

	test("runs greet through the native tool path and detached executor", async () => {
		await using directory = await workspace();
		await using resources = new AsyncDisposableStack();
		const { agent } = await open({
			cwd: directory.path,
			resources,
			personal: false,
			execute: true,
		});
		await agent.prompt(task);
		await expect.poll(() => greetings(directory.path)).toEqual(["Hello, Ada!"]);
	});

	test("does not accumulate catalogues on a second turn", async () => {
		await using directory = await workspace();
		await using resources = new AsyncDisposableStack();
		const { agent, contexts } = await open({
			cwd: directory.path,
			resources,
			personal: false,
			execute: false,
		});
		await agent.prompt(task);
		const previous = contexts.length;
		await agent.prompt(`Follow up on ${probe}.`);
		expect(previous).toBeGreaterThan(0);
		expect(contexts.length).toBeGreaterThan(previous);
		for (const context of contexts) {
			expectIntroduction(context, "greet");
			expect(context.match(/<available_norn_workflows>/g)).toHaveLength(1);
			expect(context.match(/<norn-docs-intro>/g)).toHaveLength(1);
		}
	});

	test("introduces personal and project applications independently", async () => {
		await using directory = await workspace();
		const context = await firstContext({ cwd: directory.path, personal: true });
		expectIntroduction(context, "greet");
		expect(context).toContain("<id>salute</id>");
		expect(context).toContain("Use when saving a personal greeting.");
		expect(context.match(/<available_norn_workflows>/g)).toHaveLength(2);
	});

	test("reloads changed workflow registrations in a fresh session", async () => {
		await using directory = await workspace();
		const project = { cwd: directory.path, personal: false };
		expectIntroduction(await firstContext(project), "greet");
		await writeFile(join(directory.path, "norn.workflow"), "welcome");
		const refreshed = await firstContext(project);
		expectIntroduction(refreshed, "welcome");
		expect(refreshed).not.toContain("<id>greet</id>");
	});
}
