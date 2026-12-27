import assert from "node:assert/strict";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "vitest";
import {
	collectDocumentationBundle,
	generateDocumentationAssets,
} from "./generate-documentation-assets.ts";
import { validateDocumentationBundle } from "../packages/sdk/src/internal/documentation-bundle.ts";
const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const bundle = {
	version: "0.1.0",
	files: [
		{ path: "README.md", content: "# Documentation\n" },
		{
			path: "docs/README.md",
			content: "[Example](../examples/demo/plugin.ts)\n",
		},
		{
			path: "examples/demo/plugin.ts",
			content: "export const greeting = 'Héllo!';\n",
		},
	],
};

async function createFixture(context: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "norn-documentation-"));
	context.onTestFinished(() => rm(root, { recursive: true, force: true }));
	return root;
}

for (const path of [
	"../escape",
	"/absolute",
	"C:/drive",
	"a\\b",
	"a/./b",
	"a//b",
	"CON.txt",
	"a/../b",
	"trailing.",
]) {
	test(`reject unsafe or nonportable bundle path ${path}`, () => {
		assert.throws(
			() =>
				validateDocumentationBundle({
					...bundle,
					files: [...bundle.files, { path, content: "bad" }],
				}),
			/Invalid documentation asset path/,
		);
	});
}

test("reject duplicate/case-colliding files, file-directory collisions and missing required assets", () => {
	for (const path of ["README.md", "readme.md", "docs"]) {
		assert.throws(
			() =>
				validateDocumentationBundle({
					...bundle,
					files: [...bundle.files, { path, content: "bad" }],
				}),
			/Duplicate|collision/,
		);
	}
	assert.throws(
		() => validateDocumentationBundle({ ...bundle, files: [] }),
		/Missing documentation asset/,
	);
});

test("documentation includes every local Markdown link target", async () => {
	const assets = await collectDocumentationBundle({ packageRoot });
	assert.ok(
		assets.files.some((file) => file.path === "packages/sdk/src/api.ts"),
	);
	assert.ok(assets.files.some((file) => file.path === "docs/providers.md"));
	assert.ok(
		!assets.files.some(
			(file) =>
				file.path.endsWith(".generated.ts") || file.path.includes("/.norn/"),
		),
	);
	const paths = new Set(assets.files.map((file) => file.path));
	for (const file of assets.files.filter((file) => file.path.endsWith(".md"))) {
		for (const match of file.content.matchAll(/\]\(([^)]+)\)/g)) {
			const link = match[1].split("#")[0];
			if (!link || /^[a-z]+:/i.test(link)) continue;
			const target = new URL(link, `file:///${file.path}`).pathname.slice(1);
			assert.ok(
				paths.has(target) ||
					[...paths].some((path) =>
						path.startsWith(target.replace(/\/$/, "") + "/"),
					),
				`${file.path}: ${link}`,
			);
		}
	}
});

test("asset collection excludes host integrations and runtime/dependency files and refuses symlinked assets", async (context) => {
	const root = await createFixture(context);
	for (const file of [
		...bundle.files,
		{ path: "packages/sdk/package.json", content: '{"version":"0.1.0"}' },
		{ path: "packages/sdk/src/api.ts", content: "export {};" },
		{ path: "packages/sdk/src/cli.ts", content: "export {};" },
		{ path: "packages/core/src/agent-protocol.ts", content: "export {};" },
		{ path: "packages/pi-norn/src/index.ts", content: "export {};" },
		{ path: "packages/cursor-norn/src/index.ts", content: "export {};" },
		{ path: "examples/demo/plugin.test.ts", content: 'import "vitest";' },
		{ path: "docs/providers.md", content: "# Provider setup\n" },
		{ path: "examples/.norn/test/runs/private.json", content: "private run" },
		{
			path: "examples/node_modules/dependency/index.ts",
			content: "dependency",
		},
		{ path: "examples/demo/auth.json", content: "credential" },
		{ path: "examples/demo/.env.json", content: "environment" },
		{ path: "examples/demo/key.pem", content: "key" },
	]) {
		await mkdir(join(root, ...file.path.split("/").slice(0, -1)), {
			recursive: true,
		});
		await writeFile(join(root, file.path), file.content);
	}
	const collected = await collectDocumentationBundle({ packageRoot: root });
	assert.equal(collected.files.length, bundle.files.length + 5);
	const first = await generateDocumentationAssets({ packageRoot: root });
	const output = join(root, "packages/sdk/assets/documentation.json");
	const content = await readFile(output, "utf8");
	const { version, files } = JSON.parse(content);
	assert.equal(version, bundle.version);
	assert.deepEqual(
		files.map((file: { path: string }) => file.path),
		[
			"README.md",
			"docs/README.md",
			"docs/providers.md",
			"examples/demo/plugin.ts",
		],
	);
	assert.deepEqual(
		await generateDocumentationAssets({ packageRoot: root }),
		first,
	);
	assert.equal(await readFile(output, "utf8"), content);
	assert.ok(
		!collected.files.some(
			(file) =>
				file.path.startsWith("packages/pi-norn/") ||
				file.path.startsWith("packages/cursor-norn/"),
		),
	);
	assert.ok(
		!collected.files.some((file) =>
			/private run|dependency|credential|environment|key/.test(file.content),
		),
	);
	if (process.platform !== "win32") {
		await symlink(join(root, "README.md"), join(root, "docs/symlink.md"));
		await assert.rejects(
			collectDocumentationBundle({ packageRoot: root }),
			/must not be symlinks/,
		);
	}
});
