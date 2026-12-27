import type {
	NornAnyWorkflowDeclaration,
	NornProjectInspection,
	NornWorkflowDiagnostic,
} from "../index.ts";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { AssertError } from "typebox/value";
import { errorMessage } from "./errors.ts";
import { NornWorkflowRegistry } from "./workflow-registry.ts";

export type NornApplication = {
	readonly name: string;
	readonly workflows: readonly NornAnyWorkflowDeclaration[];
	readonly config?: Readonly<Record<string, unknown>>;
};

export function registerApplication(application: NornApplication) {
	const { name, workflows, config = {} } = application;
	if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(name))
		throw new Error("Invalid application name: " + name);
	const cwd = process.cwd();
	const runsRoot = join(cwd, ".norn", name, "runs");
	const registry = new NornWorkflowRegistry();
	const diagnostics: NornWorkflowDiagnostic[] = [];
	const contracts = [];

	for (const workflow of workflows) {
		let stage: NornWorkflowDiagnostic["stage"] = "declaration";
		try {
			if (registry.workflowById(workflow.id)) stage = "duplicate";
			registry.register({ workflow, config });
			stage = "schema";
			const contract = registry.inspect(workflow.id);
			if (contract) contracts.push(contract);
		} catch (error) {
			diagnostics.push({
				workflowId: workflow?.id ?? null,
				scopeId: workflow?.scope?.id ?? null,
				stage: error instanceof AssertError ? "config" : stage,
				message: errorMessage(error),
				issues: error instanceof AssertError ? error.cause.errors : [],
			});
		}
	}
	const configurations = diagnostics.some((d) => d.stage === "schema")
		? []
		: registry.configurationInfos();
	const inspection: NornProjectInspection = {
		project: { name, cwd, runsRoot, configurations },
		workflows: contracts,
		diagnostics,
		isComplete: diagnostics.length === 0,
	};
	const fingerprint = createHash("sha256")
		.update(
			JSON.stringify([
				name,
				contracts,
				config,
				workflows.map((workflow) => workflow?.execute?.toString()),
			]),
		)
		.digest("hex");
	return { cwd, runsRoot, registry, inspection, fingerprint };
}
