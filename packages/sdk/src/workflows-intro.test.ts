import assert from "node:assert/strict";
import {
	prepareApplication,
	writeApplication,
	withRuntime,
	readEntrypoints,
} from "../../../tests/helpers/mcp.ts";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "vitest";
import { renderNornWorkflowsIntro } from "./workflows-intro.ts";
async function createFixture(context: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "norn-workflows-intro-"));
	context.onTestFinished(() => rm(root, { recursive: true, force: true }));
	const cwd = join(root, "nested");
	await mkdir(cwd);
	await prepareApplication(root);
	const introduce = () =>
		withRuntime({ cwd, args: [join(root, "app.ts")] }, readEntrypoints);
	const configure = (modules: readonly string[]) =>
		writeApplication(root, modules);
	return { root, introduce, configure };
}

function workflowModule(instructions: string | false): string {
	return `
import { workflowScope } from "@vimhead.dev/norn";
import { Type } from "typebox";
const scope = workflowScope({ name: "example" });
export default [scope.workflow({
  name: "brief",
  entrypoint: ${JSON.stringify(instructions === false ? false : { instructions })},
  args: Type.Object({ task: Type.String() }),
  execute() { throw new Error("Discovery must not execute workflows"); },
})];
`;
}

test("renderer omits empty catalogues and XML-escapes entrypoint fields", () => {
	const internal = {
		id: "internal",
		isEntrypoint: false,
		configKey: "internal",
	};
	assert.equal(renderNornWorkflowsIntro([]), "");
	assert.equal(renderNornWorkflowsIntro([internal]), "");
	const intro = renderNornWorkflowsIntro([
		internal,
		{
			id: "a<&>\"'",
			isEntrypoint: true,
			configKey: "entry",
			instructions: 'Use when comparing "a" & <b>\'s output.\nKeep evidence.',
		},
	]);
	assert.ok(
		intro.startsWith(
			"The following Norn workflows are available in the current project.",
		),
	);
	assert.ok(intro.includes("call the MCP tool"));
	assert.ok(intro.includes("`project.inspect`"));
	assert.ok(intro.includes("<id>a&lt;&amp;&gt;&quot;&apos;</id>"));
	assert.ok(
		intro.includes(
			"<instructions>Use when comparing &quot;a&quot; &amp; &lt;b&gt;&apos;s output.\nKeep evidence.</instructions>",
		),
	);
	assert.ok(!intro.includes("internal"));
});

test("MCP advertises fresh entrypoints after restarting an application without creating run state", async (context) => {
	const fixture = await createFixture(context);
	assert.deepEqual(await fixture.introduce(), "");
	await fixture.configure([]);
	assert.deepEqual(await fixture.introduce(), "");
	const source = join(fixture.root, "workflow.ts");
	await fixture.configure(["./workflow.ts"]);
	await writeFile(source, workflowModule(false));
	assert.deepEqual(await fixture.introduce(), "");
	await writeFile(
		source,
		workflowModule("Use when you need a research brief & citations."),
	);
	const intro = await fixture.introduce();
	assert.ok(intro.includes("<available_norn_workflows>"));
	assert.ok(intro.includes("<id>example.brief</id>"));
	assert.ok(
		intro.includes(
			"<instructions>Use when you need a research brief &amp; citations.</instructions>",
		),
	);
	await writeFile(
		source,
		workflowModule("Use when you need the updated capability."),
	);
	const updated = await fixture.introduce();
	assert.ok(updated.includes("updated capability"));
	assert.ok(!updated.includes("research brief"));
	await writeFile(source, workflowModule(false));
	assert.deepEqual(await fixture.introduce(), "");
	await assert.rejects(access(join(fixture.root, ".norn")), { code: "ENOENT" });
});

test("MCP fails on invalid configuration or incomplete discovery instead of advertising partial entrypoints", async (context) => {
	const fixture = await createFixture(context);
	await fixture.configure(["./valid.ts", "./valid.ts"]);
	await writeFile(
		join(fixture.root, "valid.ts"),
		workflowModule("Use when testing complete discovery."),
	);
	await assert.rejects(fixture.introduce(), (error) => {
		const response = String(error);
		assert.match(response, /incomplete/);
		assert.match(response, /example.brief/);
		assert.ok(!response.includes("<available_norn_workflows>"));
		return true;
	});
});
