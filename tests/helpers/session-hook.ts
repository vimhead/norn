import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import type { TestContext } from "vitest";
import { linkDependencies } from "./mcp.ts";

export async function createHookFixture(
	context: TestContext,
	host: "claude" | "codex" | "cursor",
) {
	const cwd = await realpath(await mkdtemp(join(tmpdir(), "bound session ")));
	context.onTestFinished(() => rm(cwd, { recursive: true, force: true }));
	await linkDependencies(cwd);
	const application = join(cwd, "app with spaces.mjs");
	const script = join(cwd, "hook.mjs");
	const adapter = new URL(
		`../../packages/${host}-norn/dist/index.js`,
		import.meta.url,
	);
	const binding = {
		name: "team",
		command: process.execPath,
		args: [application, "profile $(false)"],
		env: { TEAM_DIR: cwd },
	};
	await writeFile(
		script,
		`import {sessionStart} from ${JSON.stringify(adapter.href)};
 await sessionStart(${JSON.stringify(binding)});`,
	);
	await writeFile(
		application,
		`
import {appendFileSync} from "node:fs";
import {serve} from "@vimhead.dev/norn/mcp";
import {workflow} from "@vimhead.dev/norn";
import {Type} from "typebox";
appendFileSync(process.env.TEAM_DIR+"/launches","start\\n");
if(process.cwd()!==process.env.TEAM_DIR || process.argv[2]!=="profile $(false)") throw new Error("Wrong launch");
const greet=workflow({name:"greet",entrypoint:{instructions:"Use when greeting a team."},args:Type.Object({}),execute({run}){return run.complete()}});
await serve({name:"test",workflows:[greet]});
`,
	);
	return {
		cwd,
		application,
		async invoke(event: object) {
			const child = spawn(process.execPath, [script], {
				cwd: tmpdir(),
				env: { ...process.env, CURSOR_PROJECT_DIR: cwd },
			});
			child.stdin.end(JSON.stringify(event));
			const [[code], stdout, stderr] = await Promise.all([
				once(child, "close"),
				text(child.stdout),
				text(child.stderr),
			]);
			return { code, stdout, stderr };
		},
	};
}
