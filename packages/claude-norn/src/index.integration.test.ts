import { claudeCode } from "@vimhead.dev/utgard/drivers/claude-code";
import {
	messages,
	toolUse,
	text,
} from "@vimhead.dev/utgard/protocols/anthropic/messages";
import { join } from "node:path";
import {
	binding,
	hookSettings,
	probe,
	put,
	testAdapter,
} from "../../../tests/helpers/harness.ts";

async function install(root: string, name: "norn" | "personal") {
	const server = binding(name);
	await put(
		join(root, ".claude/settings.json"),
		hookSettings("claude", server),
	);
	await put(
		join(root, name === "norn" ? ".mcp.json" : ".claude.json"),
		JSON.stringify({
			mcpServers: { [name]: { command: server.command, args: server.args } },
		}),
	);
}

testAdapter(async ({ cwd, resources, personal, execute }) => {
	const contexts: string[] = [];
	let searched = false;
	let called = false;
	const server = resources.use(
		await messages({
			handler({ body, rawBody }) {
				if (!body.tools?.length || !rawBody.includes(probe))
					return text("Ready.");
				contexts.push(JSON.stringify([body.system, body.messages]));
				if (!execute || called) return text("Done.");
				if (
					!searched &&
					body.tools.some((tool) => tool.name === "ToolSearch")
				) {
					searched = true;
					return toolUse("ToolSearch", { query: "select:mcp__norn__greet" });
				}
				called = true;
				return toolUse("mcp__norn__greet", { name: "Ada" });
			},
		}),
	);
	const agent = resources.use(
		await claudeCode({
			cwd,
			baseUrl: server.url,
			apiKey: "fixture",
			model: "claude-sonnet-4-6",
			allowedTools: ["mcp__norn"],
		}),
	);
	await install(cwd, "norn");
	if (personal) await install(agent.home, "personal");
	return { agent, contexts };
});
