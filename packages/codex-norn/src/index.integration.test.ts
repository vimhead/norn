import { codex } from "@vimhead.dev/utgard/drivers/codex";
import {
	responses,
	functionCall,
	text,
} from "@vimhead.dev/utgard/protocols/openai/responses";
import { join } from "node:path";
import { appendFile } from "node:fs/promises";
import {
	binding,
	hookSettings,
	probe,
	put,
	testAdapter,
} from "../../../tests/helpers/harness.ts";

async function install(root: string, name: "norn" | "personal") {
	const server = binding(name);
	await put(join(root, ".codex/hooks.json"), hookSettings("codex", server));
	const config = join(root, ".codex/config.toml");
	const mcp = `
[mcp_servers.${name}]
command = "${server.command}"
args = ${JSON.stringify(server.args)}
required = true
default_tools_approval_mode = "approve"
`;
	if (name === "personal") await appendFile(config, mcp);
	else await put(config, mcp);
}

testAdapter(async ({ cwd, resources, personal, execute }) => {
	const contexts: string[] = [];
	const server = resources.use(
		await responses({
			handler({ body, rawBody }) {
				if (!body.tools?.length || !rawBody.includes(probe))
					return text("Ready.");
				contexts.push(JSON.stringify([body.instructions, body.input]));
				if (!execute || contexts.length !== 1) return text("Done.");
				return functionCall({
					name: "greet",
					namespace: "mcp__norn",
					arguments: { name: "Ada" },
				});
			},
		}),
	);
	const agent = resources.use(
		await codex({
			cwd,
			baseUrl: server.url,
			apiKey: "fixture",
			model: "gpt-5.4",
			trustProject: true,
			execArgs: ["--dangerously-bypass-hook-trust"],
		}),
	);
	await install(cwd, "norn");
	if (personal) await install(agent.home, "personal");
	return { agent, contexts };
});
