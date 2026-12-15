import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveNornRuntime } from "./runtime-resolution.mjs";

const runExecutable = promisify(execFile);

function readIntroResponse({ stdout, group }) {
	const response = JSON.parse(stdout);
	if (
		!response ||
		typeof response !== "object" ||
		typeof response.intro !== "string" ||
		(group === "docs" && response.intro.trim().length === 0)
	)
		throw new Error("Invalid Norn introduction response");
	return response.intro;
}

async function loadIntroduction({ invocation, cwd, group }) {
	const { stdout } = await runExecutable(
		invocation.executable,
		[...invocation.args, group, "intro"],
		{ cwd, timeout: 10_000 },
	);
	const intro = readIntroResponse({ stdout, group });
	return group === "docs"
		? `<norn-docs-intro>\n${intro}\n</norn-docs-intro>`
		: intro;
}

export async function loadHostIntroduction({
	executableOverride,
	cwd,
	groups,
}) {
	const invocation = await resolveNornRuntime({
		cwd,
		executableOverride,
		isProjectTrusted: true,
		nodeExecutable: process.execPath,
	});
	const introductions = await Promise.all(
		groups.map((group) => loadIntroduction({ invocation, cwd, group })),
	);
	return introductions.filter(Boolean).join("\n\n");
}
