import { posix } from "node:path";

export type NornDocumentationFile = {
	readonly path: string;
	readonly content: string;
};

export type NornDocumentationBundle = {
	readonly version: string;
	readonly files: readonly NornDocumentationFile[];
};

export const DOCUMENTATION_PATHS = {
	readme: "README.md",
	index: "docs/README.md",
} as const;

export function validateDocumentationBundle(
	bundle: NornDocumentationBundle,
): void {
	if (typeof bundle.version !== "string" || bundle.version.length === 0)
		throw new Error("Documentation bundle version must not be empty");
	for (const file of bundle.files) {
		if (typeof file.content !== "string")
			throw new Error(`Documentation asset must contain text: ${file.path}`);
	}
	validateDocumentationPaths(bundle.files.map((file) => file.path));
}

export function documentationResourceFiles(bundle: NornDocumentationBundle) {
	const linkedPaths = new Set<string>();
	for (const { path, content } of bundle.files) {
		if (!path.endsWith(".md")) continue;
		for (const [, target] of content.matchAll(/\]\(([^)#]+)(?:#[^)]+)?\)/g))
			linkedPaths.add(posix.join(posix.dirname(path), target));
	}
	return bundle.files.filter(
		({ path }) =>
			path.endsWith(".md") ||
			(path.startsWith("examples/") && !path.endsWith(".test.ts")) ||
			linkedPaths.has(path),
	);
}

function validateDocumentationPaths(files: readonly string[]): void {
	if (!Array.isArray(files)) throw new Error("Missing documentation inventory");
	const paths = new Set<string>();
	for (const path of files) {
		if (
			typeof path !== "string" ||
			!/^[a-zA-Z0-9._/-]+$/.test(path) ||
			path
				.split("/")
				.some(
					(part) =>
						part === "" ||
						part === "." ||
						part === ".." ||
						part.endsWith(".") ||
						/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
				)
		) {
			throw new Error(`Invalid documentation asset path: ${path}`);
		}
		const portablePath = path.toLowerCase();
		if (paths.has(portablePath))
			throw new Error(`Duplicate documentation asset path: ${path}`);
		paths.add(portablePath);
	}
	for (const path of paths) {
		const parts = path.split("/");
		while (parts.pop() && parts.length > 0) {
			if (paths.has(parts.join("/")))
				throw new Error(`Documentation file/directory collision: ${path}`);
		}
	}
	for (const path of [DOCUMENTATION_PATHS.readme, DOCUMENTATION_PATHS.index]) {
		if (!files.includes(path))
			throw new Error(`Missing documentation asset: ${path}`);
	}
	if (!files.some((path) => path.startsWith("examples/")))
		throw new Error("Missing documentation examples");
}
