import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { workflowScope } from "@vimhead.dev/norn";
import { Type } from "typebox";

const provider = workflowScope({ name: "provider" });
const check = provider.workflow({
	name: "check",
	entrypoint: {
		instructions:
			"Use when exercising a configured provider in a native worker.",
	},
	args: Type.Object({}),
	async execute({ paths, agents, run }) {
		const result = await agents.prompt({
			label: "check",
			cwd: paths.workspace,
			models: [{ provider: "norn-offline", id: "fixture" }],
			tools: [],
			prompt: "Return ok",
			response: Type.Object({ ok: Type.Boolean() }),
			maxAttempts: 1,
		});
		const resultPath = "result.json";
		await writeFile(join(paths.workspace, resultPath), JSON.stringify(result));
		return run.complete({ data: { resultPath } });
	},
});

export default [check];
