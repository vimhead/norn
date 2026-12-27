import { pi } from "@vimhead.dev/utgard/drivers/pi";
import {
	responses,
	functionCall,
	text,
} from "@vimhead.dev/utgard/protocols/openai/responses";
import { join, resolve } from "node:path";
import {
	binding,
	probe,
	put,
	testAdapter,
} from "../../../tests/helpers/harness.ts";

async function install(directory: string, name: "norn" | "personal") {
	const adapter = resolve("packages/pi-norn/dist/index.js");
	await put(
		join(directory, "extensions", name + ".ts"),
		`import {registerNorn} from "${adapter}"; export default pi=>registerNorn(pi,${JSON.stringify(binding(name))});`,
	);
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
				if (body.tools.some((tool) => tool.name === "codemode")) {
					return functionCall({
						name: "codemode",
						arguments: {
							code: 'return await tools.mcp__norn__greet({name:"Ada"})',
						},
					});
				}
				return functionCall({
					name: "mcp__norn__greet",
					arguments: { name: "Ada" },
				});
			},
		}),
	);
	const agent = resources.use(
		await pi({
			cwd,
			baseUrl: server.url,
			apiKey: "fixture",
			model: "probe",
			api: "openai-responses",
			approve: true,
		}),
	);
	await install(join(cwd, ".pi"), "norn");
	if (personal) await install(join(agent.home, ".pi/agent"), "personal");
	return { agent, contexts };
});
