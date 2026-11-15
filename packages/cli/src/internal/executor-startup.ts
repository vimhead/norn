import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeJsonAtomically } from "@vimhead.dev/norn-core/atomic-files";
import { isNodeError } from "@vimhead.dev/norn-core/errors";
import type {
	NornRunLaunchRequest,
	NornRunResumeRequest,
} from "./launch-request.ts";

export const EXECUTOR_START_TIMEOUT_MS = 60_000;

type ExecutorStartupResult =
	| { readonly status: "starting"; readonly at: string }
	| { readonly status: "ready"; readonly at: string }
	| { readonly status: "failed"; readonly at: string; readonly error: string };

export class NornExecutorStartup {
	readonly resultPath: string;
	readonly diagnosticsPath: string;

	constructor(input: {
		readonly runRoot: string;
		readonly request: NornRunLaunchRequest | NornRunResumeRequest;
	}) {
		const request = input.request;
		const identity =
			request.type === "run"
				? request.id
				: (request.requestId ?? request.createdAt);
		const attempt = createHash("sha256")
			.update(`${request.type}:${identity}`)
			.digest("hex");
		this.resultPath = join(input.runRoot, "executor", `${attempt}.json`);
		this.diagnosticsPath = join(input.runRoot, "executor", `${attempt}.log`);
	}

	async readResult(): Promise<ExecutorStartupResult | undefined> {
		try {
			const result: ExecutorStartupResult = JSON.parse(
				await readFile(this.resultPath, "utf8"),
			);
			if (
				(result.status !== "starting" &&
					result.status !== "ready" &&
					result.status !== "failed") ||
				typeof result.at !== "string" ||
				Number.isNaN(Date.parse(result.at)) ||
				(result.status === "failed" && typeof result.error !== "string")
			)
				throw new Error(`Invalid executor startup result: ${this.resultPath}`);
			return result;
		} catch (error) {
			if (isNodeError(error) && error.code === "ENOENT") return undefined;
			throw error;
		}
	}

	async begin(): Promise<void> {
		await writeJsonAtomically(this.resultPath, {
			status: "starting",
			at: new Date().toISOString(),
		});
	}

	async acknowledge(): Promise<void> {
		const result = await this.readResult();
		if (result?.status === "failed") throw new Error(result.error);
		await writeJsonAtomically(this.resultPath, {
			status: "ready",
			at: new Date().toISOString(),
		});
	}

	async fail(error: string): Promise<void> {
		await writeJsonAtomically(this.resultPath, {
			status: "failed",
			at: new Date().toISOString(),
			error,
		});
	}
}

export class NornExecutorStartupError extends Error {
	constructor(
		readonly details: {
			readonly runId: string;
			readonly runRoot: string;
			readonly diagnosticsPath: string;
			readonly reason: string;
		},
	) {
		super(
			`Executor startup failed for run ${details.runId}: ${details.reason}. Diagnostics: ${details.diagnosticsPath}`,
		);
	}
}
