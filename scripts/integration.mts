import { cp, mkdtempDisposable, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { claudeCode, codex, pi, runTests } from "@vimhead.dev/utgard/docker";

const matrix = [pi("1.10.0"), claudeCode("2.1.353"), codex("0.179.0")];
const selection = process.argv.slice(2);
for (const name of selection) {
	if (!matrix.some((harness) => harness.name === name))
		throw new Error("Unknown harness: " + name);
}

await using context = await mkdtempDisposable(join(tmpdir(), "norn-harness-"));
const excluded = new Set([
	".git",
	".norn",
	"node_modules",
	"dist",
	"auth.json",
]);
async function stage(root: string, paths: string[]) {
	for (const path of paths)
		await cp(join(root, path), join(context.path, root, path), {
			recursive: true,
			filter(source) {
				const name = basename(source);
				return !excluded.has(name) && !name.startsWith(".env");
			},
		});
}

await cp("Dockerfile.test", join(context.path, "Dockerfile.test"));
for (const file of ["package.json", "package-lock.json", "dist"]) {
	await cp(
		join("node_modules/@vimhead.dev/utgard", file),
		join(context.path, "utgard", file),
		{ recursive: true },
	);
}
await stage(".", [
	"package.json",
	"pnpm-lock.yaml",
	"pnpm-workspace.yaml",
	"tsconfig.json",
	"tsconfig.harness.json",
	"vitest.harness.ts",
	"README.md",
	"docs",
	"examples",
	"scripts",
	"tests",
]);
for (const name of await readdir("packages")) {
	await stage(join("packages", name), ["package.json", "src"]);
}

await runTests({
	context: context.path,
	dockerfile: "Dockerfile.test",
	target: "testing",
	harnesses: matrix.filter(
		(harness) => !selection.length || selection.includes(harness.name),
	),
	command: ["pnpm", "test:harness"],
	networkMode: "none",
});
