import type { McpServer } from "@modelcontextprotocol/server";
import { posix } from "node:path";
import documentation from "../../assets/documentation.json" with { type: "json" };
import { DOCUMENTATION_PATHS } from "./documentation-bundle.ts";

function resourceUri(path: string): string {
	if (path === DOCUMENTATION_PATHS.index) return "norn://docs/index";
	if (path === DOCUMENTATION_PATHS.readme) return "norn://docs/readme";
	if (path.startsWith("docs/") && path.endsWith(".md"))
		return "norn://" + path.slice(0, -3);
	if (path.startsWith("examples/")) return "norn://" + path;
	return "norn://source/" + path;
}

function resourceMimeType(path: string): string {
	switch (posix.extname(path)) {
		case ".md":
			return "text/markdown";
		case ".json":
			return "application/json";
		case ".ts":
			return "text/typescript";
		case ".mjs":
			return "text/javascript";
		default:
			return "text/plain";
	}
}

function renderMarkdownResource({
	path,
	text,
	uris,
}: {
	path: string;
	text: string;
	uris: ReadonlyMap<string, string>;
}): string {
	const markdown = text.replace(/^\|.*\|$/gm, (row) =>
		row.replace(/ +\|/g, " |").replace(/(?<=\| )-{4,}(?= \|)/g, "---"),
	);
	return markdown.replace(
		/\]\(([^)#]+)(#[^)]+)?\)/g,
		(link: string, relative: string, section: string | undefined) => {
			const target = posix.join(posix.dirname(path), relative);
			const uri = uris.get(target);
			if (!uri) return link;
			return `](${uri})` + (section ? " (" + section + ")" : "");
		},
	);
}

export function registerDocumentationResources(
	server: McpServer,
	version: string,
): void {
	if (documentation.version !== version)
		throw new Error("Documentation version does not match the Norn runtime");
	const uris = new Map(
		documentation.files.map(({ path }) => [path, resourceUri(path)]),
	);
	for (const { path, content } of documentation.files) {
		const uri = resourceUri(path);
		const mimeType = resourceMimeType(path);
		const index = path === DOCUMENTATION_PATHS.index;
		server.registerResource(
			index ? "index" : posix.basename(path),
			uri,
			{
				mimeType,
				description: index
					? "Use when authoring or repairing workflows. Start here for guides and runnable examples."
					: undefined,
			},
			async () => {
				const text =
					mimeType === "text/markdown"
						? renderMarkdownResource({ path, text: content, uris })
						: content;
				return { contents: [{ uri, mimeType, text }] };
			},
		);
	}
}
