import { defineConfig } from "vitest/config";

const suites = new Map([
	["pi", "pi-norn"],
	["claude-code", "claude-norn"],
	["codex", "codex-norn"],
]);

const adapter = suites.get(process.env.UTGARD_HARNESS ?? "");
if (!adapter) throw new Error("Run pnpm test:integration to select a harness");

export default defineConfig({
	test: {
		include: [`packages/${adapter}/src/*.integration.test.ts`],
		testTimeout: 30_000,
	},
});
