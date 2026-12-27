import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect, expectTypeOf } from "vitest";
import type { NornRuntime } from "@vimhead.dev/norn/runtime";
import type { NornRunInfo } from "@vimhead.dev/norn";
import {
	callTool,
	connectRuntime,
	linkDependencies,
	writeApplication,
} from "../../../tests/helpers/mcp.ts";

const execute = promisify(execFile);

test(
	"a file entrypoint runs without MCP, replaying runtime flags and application arguments only once per process",
	{ timeout: 30000 },
	async (context) => {
		expectTypeOf<NornRuntime["startRun"]>().returns.toEqualTypeOf<
			Promise<NornRunInfo>
		>();
		const cwd = await mkdtemp(join(tmpdir(), "norn-program-"));
		context.onTestFinished(() => rm(cwd, { recursive: true, force: true }));
		await linkDependencies(cwd);
		await writeFile(join(cwd, "preload.mjs"), "globalThis.preloaded = true;");
		await writeFile(
			join(cwd, "program.mjs"),
			`
import {runApplication} from "@vimhead.dev/norn/runtime";
import {workflow} from "@vimhead.dev/norn";
import {Type} from "typebox";
const step=workflow({
 name:"probe",entrypoint:{instructions:"Use when verifying a programmatic run."},
 args:Type.String(),
 config:Type.Object({message:Type.String()}),
 execute({args,run,config}){return run.complete({data:{preloaded:globalThis.preloaded,arg:process.argv[2],message:config.message,args}})}
});
await runApplication({name:"standalone",workflows:[step],config:{probe:{message:"configured"}}},async runtime=>{
 const run=await runtime.startRun({workflowId:"probe",args:"input"});
 const result=await runtime.waitRun({run:run.id});
 console.log(JSON.stringify(result));
});
`,
		);
		const result = await execute(
			process.execPath,
			["--import", "./preload.mjs", "program.mjs", "two words"],
			{ cwd },
		);
		expect(JSON.parse(result.stdout)).toMatchObject({
			status: "completed",
			outcome: {
				metadata: {
					data: {
						preloaded: true,
						arg: "two words",
						args: "input",
						message: "configured",
					},
				},
			},
		});
	},
);

test(
	"an active detached worker outlives its initiating server and another application cannot access its runs",
	{ timeout: 45000 },
	async (context) => {
		const cwd = await mkdtemp(join(tmpdir(), "norn-survival-"));
		context.onTestFinished(() => rm(cwd, { recursive: true, force: true }));
		await linkDependencies(cwd);
		await writeFile(
			join(cwd, "hold.ts"),
			`
import {workflow} from "@vimhead.dev/norn";
import {Type} from "typebox";
import {existsSync} from "node:fs";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
export default [workflow({name:"hold",entrypoint:{instructions:"Use when testing worker lifetime."},args:Type.Object({}),async execute({paths,run}){
 while(!existsSync(join(paths.project,"release")))await delay(50);
 return run.complete({summary:"released"});
}})];
`,
		);
		await writeApplication(cwd, ["./hold.ts"], "first");
		const first = await connectRuntime({ cwd });
		context.onTestFinished(() => first.close());
		const started = (await callTool(first, "hold")) as NornRunInfo;
		try {
			expect(started.status).toBe("running");
			await first.close();
			await writeApplication(cwd, [], "second");
			const other = await connectRuntime({ cwd });
			context.onTestFinished(() => other.close());
			expect(await callTool(other, "runs.list")).toEqual([]);
			for (const run of [
				started.id,
				started.path,
				"../../first/runs/" + started.id,
			]) {
				await expect(callTool(other, "runs.inspect", { run })).rejects.toThrow(
					/Unknown run/,
				);
			}
		} finally {
			await writeFile(join(cwd, "release"), "");
		}
		await writeApplication(cwd, ["./hold.ts"], "first");
		const next = await connectRuntime({ cwd });
		context.onTestFinished(() => next.close());
		expect(
			await callTool(next, "runs.wait", { run: started.id }),
		).toMatchObject({
			status: "completed",
			outcome: { metadata: { summary: "released" } },
		});
		expect(
			JSON.parse(
				await readFile(join(started.path, "current/run-state.json"), "utf8"),
			).id,
		).toBe(started.id);
	},
);
