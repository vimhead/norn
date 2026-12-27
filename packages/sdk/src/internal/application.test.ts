import { test, expect } from "vitest";
import { Type } from "typebox";
import { workflowScope, workflow } from "../index.ts";
import { registerApplication } from "./application.ts";

const step = {
	name: "review",
	args: Type.Object({}),
	entrypoint: false,
	execute: () => {
		throw new Error("must not run");
	},
} as const;
const scope = workflowScope({
	name: "reports",
	config: Type.Object({ count: Type.Integer({ default: 3 }) }),
});
const review = scope.workflow({
	...step,
	config: Type.Object({ label: Type.String() }),
});
test("registration decodes shared scope and workflow configuration", () => {
	const { inspection } = registerApplication({
		name: "reports",
		workflows: [review],
		config: { "reports.review": { label: "ok" } },
	});
	expect(inspection.isComplete).toBe(true);
	expect(inspection.project.configurations).toMatchObject([
		{ key: "reports.review", config: { label: "ok" } },
		{ key: "reports", config: { count: 3 } },
	]);
});
test("registration reports configuration and ownership errors without executing steps", () => {
	const invalid = registerApplication({ name: "reports", workflows: [review] });
	expect(invalid.inspection.diagnostics).toMatchObject([
		{ stage: "config", workflowId: "reports.review", scopeId: "reports" },
	]);
	const first = scope.workflow(step);
	const second = workflowScope({ name: "reports" }).workflow({
		...step,
		name: "other",
	});
	const collision = workflow({ ...step, name: "reports" });
	const { inspection } = registerApplication({
		name: "test",
		workflows: [first, second, collision],
	});
	expect(inspection.diagnostics.map((d) => d.message)).toEqual([
		expect.stringContaining("Duplicate workflow scope"),
		expect.stringContaining("Ambiguous configuration key"),
	]);
});
test.each(["", "..", "../second", "first/second"])(
	"rejects non-local application name %j",
	(name) => {
		expect(() => registerApplication({ name, workflows: [] })).toThrow(
			/application name/,
		);
	},
);
