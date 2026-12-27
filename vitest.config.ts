import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: [
			"packages/*/src/**/*.test.ts",
			"examples/**/*.test.ts",
			"scripts/**/*.test.ts",
		],
		exclude: ["**/*.integration.test.ts"],
		pool: "forks",
		testTimeout: 30_000,
		hookTimeout: 30_000,
	},
});
