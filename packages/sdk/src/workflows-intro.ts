import type { NornRegisteredWorkflowInfo } from "./index.ts";

export function renderNornWorkflowsIntro(
	workflows: readonly NornRegisteredWorkflowInfo[],
): string {
	const entrypoints = workflows.filter((workflow) => workflow.isEntrypoint);
	if (entrypoints.length === 0) return "";
	return [
		"The following Norn workflows are available in the current project.",
		"When a task matches, call the MCP tool named by its workflow ID with the declared arguments.",
		"Restart the application after workflow changes. Use `project.inspect` for configuration and gate details.",
		"",
		"<available_norn_workflows>",
		...entrypoints.flatMap((workflow) => [
			"  <workflow>",
			`    <id>${escapeXml(workflow.id)}</id>`,
			`    <instructions>${escapeXml(workflow.instructions ?? "")}</instructions>`,
			"  </workflow>",
		]),
		"</available_norn_workflows>",
	].join("\n");
}

function escapeXml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}
