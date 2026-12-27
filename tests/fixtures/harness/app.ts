import { serve } from "@vimhead.dev/norn/mcp";
import { workflow } from "@vimhead.dev/norn";
import { Type } from "typebox";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const name = process.argv[2];
const greeting = workflow({
	name: await readFile(name + ".workflow", "utf8"),
	entrypoint: { instructions: "Use when saving a " + name + " greeting." },
	args: Type.Object({ name: Type.String() }),
	async execute({ args, paths, run }) {
		const text = `Hello, ${args.name}!`;
		await writeFile(join(paths.workspace, "greeting.txt"), text);
		return run.complete({ summary: text, data: { greeting: text } });
	},
});
await serve({ name, workflows: [greeting] });
