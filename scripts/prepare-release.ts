import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertTipVersion, PUBLISHED_WORKSPACES } from "./release-packages.ts";

export async function prepareRelease(input: {
	readonly workspaceRoot: string;
	readonly version: string;
}): Promise<void> {
	assertTipVersion(input.version);
	const manifestPaths = [
		"package.json",
		...PUBLISHED_WORKSPACES.map(
			(workspace) => `packages/${workspace}/package.json`,
		),
	];
	for (const path of manifestPaths) {
		const absolutePath = join(input.workspaceRoot, path);
		const manifest = JSON.parse(await readFile(absolutePath, "utf8"));
		await writeFile(
			absolutePath,
			`${JSON.stringify({ ...manifest, version: input.version }, null, 2)}\n`,
		);
	}
}

if (
	process.argv[1] &&
	(await realpath(process.argv[1])) === fileURLToPath(import.meta.url)
) {
	const [version, ...extra] = process.argv.slice(2);
	if (!version || extra.length > 0)
		throw new Error("Usage: pnpm release:prepare <version>");
	await prepareRelease({
		workspaceRoot: fileURLToPath(new URL("..", import.meta.url)),
		version,
	});
}
