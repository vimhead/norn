import { onTestFinished } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
	NornRunInfo,
	NornRunMetrics,
	NornRunCheckpoint,
	NornRunPruneResult,
	NornProjectInspection,
} from "@vimhead.dev/norn";
import { fileURLToPath } from "node:url";

type Results = {
	"runtime.inspect": { version: string; name: string };
	"project.inspect": NornProjectInspection;
	"runs.resume": NornRunInfo;
	"runs.wait": NornRunInfo;
	"runs.inspect": NornRunInfo;
	"runs.list": NornRunInfo[];
	"runs.metrics": NornRunMetrics;
	"runs.rollback": NornRunInfo;
	"runs.checkpoints": NornRunCheckpoint[];
	"runs.prune": NornRunPruneResult;
};

type ToolOutput<Name extends string> = Name extends keyof Results
	? Results[Name]
	: NornRunInfo;

export async function readTextResource(
	client: Client,
	uri: string,
): Promise<string> {
	const { contents } = await client.readResource({ uri });
	if (
		contents.length !== 1 ||
		contents[0].uri !== uri ||
		!("text" in contents[0])
	)
		throw new Error("Expected one text resource for " + uri);
	return contents[0].text;
}

export function readEntrypoints(client: Client) {
	return readTextResource(client, "norn://project/entrypoints");
}

export class ToolError extends Error {
	constructor(
		readonly data: unknown,
		message: string,
	) {
		super(message);
	}
}

export async function linkDependencies(cwd: string) {
	await symlink(
		fileURLToPath(new URL("../../node_modules", import.meta.url)),
		join(cwd, "node_modules"),
		"junction",
	);
}
export async function writeApplication(
	cwd: string,
	modules: readonly string[] = [],
	name = "test",
) {
	const imports = modules.map(
		(path, index) =>
			"import group" + index + " from " + JSON.stringify(path) + ";",
	);
	const workflows = modules.map((_, index) => "...group" + index).join(",");
	await writeFile(
		join(cwd, "app.ts"),
		'import {serve} from "@vimhead.dev/norn/mcp";\n' +
			imports.join("\n") +
			"\nawait serve({name:" +
			JSON.stringify(name) +
			",workflows:[" +
			workflows +
			"]});",
	);
}
export async function prepareApplication(
	cwd: string,
	modules: readonly string[] = [],
) {
	await linkDependencies(cwd);
	await writeApplication(cwd, modules);
}
export async function connectRuntime({
	cwd,
	command = process.execPath,
	args = ["app.ts"],
	env = process.env,
	legacy = false,
}: {
	cwd: string;
	command?: string;
	args?: string[];
	env?: NodeJS.ProcessEnv;
	legacy?: boolean;
}) {
	const client = new Client(
		{ name: "norn-test", version: "1" },
		legacy ? {} : { versionNegotiation: { mode: { pin: "2026-07-28" } } },
	);
	const transport = new StdioClientTransport({
		command,
		args,
		cwd,
		env: Object.fromEntries(
			Object.entries(env).filter(
				(entry): entry is [string, string] => entry[1] !== undefined,
			),
		),
	});
	try {
		await client.connect(transport);
		return client;
	} catch (error) {
		await client.close();
		throw error;
	}
}

export async function callTool(
	client: Client,
	name: string,
	params: object = {},
) {
	const result = await client.callTool(
		{ name, arguments: { ...params } },
		{ resetTimeoutOnProgress: true, onprogress: () => {} },
	);
	if (result.isError) {
		const data = result.structuredContent;
		const first = result.content[0];
		throw new ToolError(
			data,
			data && typeof data === "object" && "message" in data
				? String(data.message)
				: first?.type === "text"
					? first.text
					: "Tool failed",
		);
	}
	return result.structuredContent;
}

export async function withRuntime<T>(
	options: Parameters<typeof connectRuntime>[0],
	operation: (client: Client) => Promise<T>,
) {
	const client = await connectRuntime(options);
	try {
		return await operation(client);
	} finally {
		await client.close();
	}
}

export async function writeExampleFromResources({
	client,
	example,
	destination,
}: {
	client: Client;
	example: string;
	destination: string;
}): Promise<void> {
	const prefix = "norn://examples/" + example + "/";
	const { resources } = await client.listResources();
	for (const { uri } of resources) {
		if (!uri.startsWith(prefix) || uri.endsWith(".md")) continue;
		const path = join(destination, uri.slice(prefix.length));
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, await readTextResource(client, uri));
	}
}

export function installedRuntime(
	options: Parameters<typeof connectRuntime>[0],
) {
	return <Name extends string>(
		name: Name,
		params: object = {},
		cwd = options.cwd,
	) =>
		withRuntime({ ...options, cwd }, (client) =>
			callTool(client, name, params),
		) as Promise<ToolOutput<Name>>;
}

export function testRuntime(cwd: string) {
	const connection = connectRuntime({ cwd });
	onTestFinished(async () => {
		const client = await connection;
		await client.close();
	});
	return async <Name extends string>(
		name: Name,
		params: Record<string, unknown> = {},
	): Promise<ToolOutput<Name>> =>
		callTool(await connection, name, params) as Promise<ToolOutput<Name>>;
}
