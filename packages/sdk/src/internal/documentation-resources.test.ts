import { prepareApplication } from "../../../../tests/helpers/mcp.ts";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
	withRuntime,
	readTextResource,
} from "../../../../tests/helpers/mcp.ts";

test("server instructions lead to version-matched resources for an application without workflows", async (context) => {
	const cwd = await mkdtemp(join(tmpdir(), "norn-mcp-docs-"));
	context.onTestFinished(() => rm(cwd, { recursive: true, force: true }));
	await prepareApplication(cwd, []);
	await withRuntime({ cwd }, async (client) => {
		const instructions = client.getInstructions();
		expect(instructions).toContain("norn://docs/index");
		expect(instructions).toContain("project.inspect");
		const { resources } = await client.listResources();
		const advertised = new Set(resources.map((resource) => resource.uri));
		expect(advertised.size).toBe(resources.length);
		expect(instructions).toContain(client.getServerVersion()?.version);
		const read = async (uri: string) => {
			expect(advertised.has(uri), uri).toBe(true);
			return readTextResource(client, uri);
		};
		const index = await read("norn://docs/index");
		expect(index).toContain("](norn://docs/workflows)");
		expect(index).toContain("](norn://examples/minimal-workflow/README.md)");
		expect(index).toContain("](norn://source/packages/sdk/src/api.ts)");
		expect(await read("norn://docs/workflows")).toContain("workflowScope");
		expect(await read("norn://examples/minimal-workflow/README.md")).toContain(
			"](norn://examples/minimal-workflow/plugin.ts)",
		);
		for (const resource of resources) {
			if (resource.mimeType !== "text/markdown") continue;
			const markdown = await read(resource.uri);
			for (const [, target] of markdown.matchAll(/\]\(([^)]+)\)/g)) {
				if (target.startsWith("#") || /^https?:/.test(target)) continue;
				expect(advertised.has(target), resource.uri + " -> " + target).toBe(
					true,
				);
			}
		}
		for (const [uri, path] of [
			[
				"norn://examples/minimal-workflow/plugin.ts",
				"examples/minimal-workflow/plugin.ts",
			],
			[
				"norn://examples/caller-owned-routing/input.json",
				"examples/caller-owned-routing/input.json",
			],
			["norn://source/packages/sdk/src/api.ts", "packages/sdk/src/api.ts"],
		]) {
			expect(await read(uri)).toEqual(
				await readFile(new URL("../../../../" + path, import.meta.url), "utf8"),
			);
		}
		await expect(
			client.readResource({ uri: "norn://docs/unknown" }),
		).rejects.toThrow();
	});
	await expect(access(join(cwd, ".norn"))).rejects.toMatchObject({
		code: "ENOENT",
	});
});
