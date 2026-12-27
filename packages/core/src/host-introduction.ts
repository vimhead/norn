import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { text } from "node:stream/consumers";

const catalogue = "norn://project/entrypoints";

export async function loadIntroduction(
	server: {
		readonly name: string;
		readonly command: string;
		readonly args?: readonly string[];
		readonly env?: Readonly<Record<string, string>>;
	},
	cwd: string,
): Promise<string> {
	const client = new Client({ name: "norn-host", version: "1" });
	const env = Object.fromEntries(
		Object.entries(process.env).filter(
			(entry): entry is [string, string] => entry[1] !== undefined,
		),
	);
	const transport = new StdioClientTransport({
		command: server.command,
		args: [...(server.args ?? [])],
		env: { ...env, ...server.env },
		cwd,
		stderr: "ignore",
	});
	try {
		await client.connect(transport);
		const docs = client.getInstructions();
		if (!docs?.trim()) throw new Error("Missing Norn server instructions");
		const { contents } = await client.readResource({ uri: catalogue });
		const [entry] = contents;
		if (
			contents.length !== 1 ||
			entry.uri !== catalogue ||
			!("text" in entry) ||
			typeof entry.text !== "string"
		)
			throw new Error("Invalid Norn entrypoint catalogue");
		return [
			`Norn MCP server ${JSON.stringify(server.name)}:`,
			`<norn-docs-intro>\n${docs}\n</norn-docs-intro>`,
			entry.text,
		]
			.filter(Boolean)
			.join("\n\n");
	} finally {
		await client.close();
	}
}

export function createSessionStart(host: {
	sessionDirectory(input: Record<string, unknown>): string | undefined;
	response(introduction: string): object;
}) {
	return async (server: {
		readonly name: string;
		readonly command: string;
		readonly args?: readonly string[];
		readonly env?: Readonly<Record<string, string>>;
	}): Promise<void> => {
		try {
			const input = JSON.parse(await text(process.stdin));
			const cwd = host.sessionDirectory(input);
			if (cwd === undefined) return;
			const introduction = await loadIntroduction(server, cwd);
			process.stdout.write(JSON.stringify(host.response(introduction)) + "\n");
		} catch {
			process.stderr.write(
				`Norn introduction unavailable for ${JSON.stringify(server.name)}. Check the MCP server launch settings and project.inspect.\n`,
			);
			process.exitCode = 1;
		}
	};
}

export function sessionStartDirectory(input: Record<string, unknown>) {
	if (
		input.hook_event_name !== "SessionStart" ||
		typeof input.cwd !== "string" ||
		!input.cwd ||
		typeof input.source !== "string"
	)
		throw new Error("Invalid SessionStart event");
	if (input.agent_id != null || input.agent_type != null) return;
	return input.cwd;
}

export function sessionStartResponse(additionalContext: string) {
	return {
		hookSpecificOutput: { hookEventName: "SessionStart", additionalContext },
	};
}
