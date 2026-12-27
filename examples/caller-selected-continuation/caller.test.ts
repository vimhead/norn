import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NornWorkflowArgsInput } from "@vimhead.dev/norn";
import { expect, test, type TestContext } from "vitest";
import type { write } from "./producer.ts";
import { linkDependencies, testRuntime } from "../../tests/helpers/mcp.ts";

async function copyContinuationExample(context: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "norn-continuation-"));
	context.onTestFinished(() => rm(root, { recursive: true, force: true }));
	await cp(new URL("./", import.meta.url), root, {
		recursive: true,
		filter: (path) => !path.endsWith(".test.ts"),
	});
	const args: NornWorkflowArgsInput<typeof write> = JSON.parse(
		await readFile(join(root, "input.json"), "utf8"),
	);
	await linkDependencies(root);
	return { call: testRuntime(root), args };
}

test("the copied continuation example exposes its contribution contract and completes in the supplied consumer", async (context) => {
	const { call, args } = await copyContinuationExample(context);
	const catalogue = await call("project.inspect");
	assert.equal(catalogue.isComplete, true);
	assert.deepEqual(catalogue.workflows.map((workflow) => workflow.id).sort(), [
		"greetingConsumer.saveJson",
		"greetingConsumer.saveText",
		"greetingProducer.write",
	]);
	const producer = catalogue.workflows.find(
		(workflow) => workflow.id === "greetingProducer.write",
	);
	expect(producer?.argsSchema).toHaveProperty(
		"properties.next.x-norn-workflow-ref.contributedArgsSchema.required",
		["resultPath", "summary"],
	);
	const consumer = catalogue.workflows.find(
		(workflow) => workflow.id === "greetingConsumer.saveJson",
	);
	expect(consumer?.argsSchema).toHaveProperty("required", [
		"batchId",
		"resultPath",
		"summary",
	]);
	const started = await call("greetingProducer.write", args);
	const finished = await call("runs.wait", { run: started.id });
	assert.equal(finished.status, "completed", JSON.stringify(finished));
	assert.equal(finished.health, "healthy");
	assert.equal(finished.outcome?.workflowId, "greetingConsumer.saveJson");
	assert.deepEqual(finished.outcome?.metadata?.data, {
		batchId: "batch-17",
		format: "json",
		greetingPath: "greeting.txt",
		deliveryPath: "delivery.json",
	});
	assert.equal(
		await readFile(join(finished.paths.workspace, "greeting.txt"), "utf8"),
		"Hello, Ada!",
	);
	assert.deepEqual(
		JSON.parse(
			await readFile(join(finished.paths.workspace, "delivery.json"), "utf8"),
		),
		{
			batchId: "batch-17",
			summary: "Greeting prepared for Ada.",
			greeting: "Hello, Ada!",
		},
	);
	assert.ok(
		(await call("runs.checkpoints", { run: started.id })).some(
			(checkpoint) =>
				checkpoint.message ===
				"transition: greetingProducer.write -> greetingConsumer.saveJson",
		),
	);
});

test("changing only the caller reference selects another consumer and forwards its batch ID", async (context) => {
	const { call, args } = await copyContinuationExample(context);
	const started = await call("greetingProducer.write", {
		...args,
		next: {
			workflow: "greetingConsumer.saveText",
			forwardArgs: { batchId: "batch-99" },
		},
	});
	const finished = await call("runs.wait", { run: started.id });
	assert.equal(finished.status, "completed", JSON.stringify(finished));
	assert.equal(finished.health, "healthy");
	assert.equal(finished.outcome?.workflowId, "greetingConsumer.saveText");
	assert.deepEqual(finished.outcome?.metadata?.data, {
		batchId: "batch-99",
		format: "text",
		greetingPath: "greeting.txt",
		deliveryPath: "delivery.txt",
	});
	assert.equal(
		await readFile(join(finished.paths.workspace, "delivery.txt"), "utf8"),
		"batch-99: Hello, Ada!\n",
	);
});

test("a producer contribution cannot complete delivery without the consumer's required caller context", async (context) => {
	const { call, args } = await copyContinuationExample(context);
	const started = await call("greetingProducer.write", {
		...args,
		next: { workflow: "greetingConsumer.saveJson", forwardArgs: {} },
	});
	const finished = await call("runs.wait", { run: started.id });
	assert.equal(finished.status, "failed", JSON.stringify(finished));
	assert.ok(finished.failed);
	assert.equal(
		await readFile(join(finished.paths.workspace, "greeting.txt"), "utf8"),
		"Hello, Ada!",
	);
	await assert.rejects(
		readFile(join(finished.paths.workspace, "delivery.json")),
		{ code: "ENOENT" },
	);
});
