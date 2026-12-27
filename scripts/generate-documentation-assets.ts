import {
	lstat,
	mkdir,
	readFile,
	readdir,
	realpath,
	writeFile,
} from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	validateDocumentationBundle,
	documentationResourceFiles,
	type NornDocumentationBundle,
	type NornDocumentationFile,
} from "../packages/sdk/src/internal/documentation-bundle.ts";

const ASSET_ROOTS = [
	"README.md",
	"docs",
	"examples",
	"packages/sdk/src",
	"packages/core/src",
];
const EXCLUDED_DIRECTORIES = new Set([".git", ".norn", "node_modules", "dist"]);
const TEXT_EXTENSIONS = new Set([".md", ".ts", ".mjs", ".json"]);
export async function collectDocumentationBundle(input: {
	readonly packageRoot: string;
}): Promise<NornDocumentationBundle> {
	const files: NornDocumentationFile[] = [];
	for (const path of ASSET_ROOTS)
		await collectDocumentationFiles({
			packageRoot: input.packageRoot,
			path,
			files,
		});
	files.sort((left, right) =>
		left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
	);
	const { version }: { version: string } = JSON.parse(
		await readFile(
			join(input.packageRoot, "packages/sdk/package.json"),
			"utf8",
		),
	);
	const bundle = { version, files };
	validateDocumentationBundle(bundle);
	return bundle;
}

async function collectDocumentationFiles(input: {
	readonly packageRoot: string;
	readonly path: string;
	readonly files: NornDocumentationFile[];
}): Promise<void> {
	const { packageRoot, path, files } = input;
	const absolutePath = join(packageRoot, path);
	const stat = await lstat(absolutePath);
	if (stat.isSymbolicLink())
		throw new Error(`Documentation assets must not be symlinks: ${path}`);
	if (stat.isDirectory()) {
		for (const entry of await readdir(absolutePath, { withFileTypes: true })) {
			if (
				EXCLUDED_DIRECTORIES.has(entry.name) ||
				entry.name === "auth.json" ||
				entry.name.startsWith(".env")
			)
				continue;
			await collectDocumentationFiles({
				packageRoot,
				path: `${path}/${entry.name}`,
				files,
			});
		}
		return;
	}
	if (
		path.endsWith(".generated.ts") ||
		!stat.isFile() ||
		!TEXT_EXTENSIONS.has(extname(path))
	)
		return;
	files.push({ path, content: await readFile(absolutePath, "utf8") });
}

export async function generateDocumentationAssets(input: {
	readonly packageRoot: string;
}): Promise<{ files: number; bytes: number }> {
	const bundle = await collectDocumentationBundle(input);
	const files = documentationResourceFiles(bundle);
	const content = JSON.stringify({ version: bundle.version, files }) + "\n";
	const outputPath = join(
		input.packageRoot,
		"packages/sdk/assets/documentation.json",
	);
	await mkdir(dirname(outputPath), { recursive: true });
	await writeFile(outputPath, content, "utf8");
	return { files: files.length, bytes: Buffer.byteLength(content) };
}

if (
	process.argv[1] &&
	(await realpath(process.argv[1])) === fileURLToPath(import.meta.url)
) {
	const packageRoot = fileURLToPath(new URL("..", import.meta.url));
	const result = await generateDocumentationAssets({ packageRoot });
	console.log(
		`MCP documentation: ${result.files} resources, ${result.bytes} bytes`,
	);
}
