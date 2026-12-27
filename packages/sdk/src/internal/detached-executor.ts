import { spawn } from "node:child_process";
import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isNodeError } from "@vimhead.dev/norn-core/errors";
import { errorMessage } from "./errors.ts";
import {
	NornExecutorStartup,
	NornExecutorStartupError,
} from "./executor-startup.ts";
import type {
	NornRunLaunchRequest,
	NornRunResumeRequest,
} from "./launch-request.ts";

export type NornExecutorArgv = readonly [executable: string, ...args: string[]];

export class NornDetachedExecutor {
	constructor(
		private readonly input: {
			readonly registration: string;
			readonly invocation: NornExecutorArgv;
			readonly startupTimeoutMs: number;
		},
	) {}

	async start(input: {
		readonly projectRoot: string;
		readonly runRoot: string;
		readonly request: NornRunLaunchRequest | NornRunResumeRequest;
	}): Promise<void> {
		const startup = new NornExecutorStartup(input);
		await mkdir(dirname(startup.diagnosticsPath), { recursive: true });
		const output = await open(startup.diagnosticsPath, "a", 0o600);
		try {
			await startup.begin();
			const child = spawn(
				this.input.invocation[0],
				this.input.invocation.slice(1),
				{
					cwd: input.projectRoot,
					env: {
						...process.env,
						NORN_INTERNAL_REGISTRATION: this.input.registration,
						NORN_INTERNAL_RUN_ID: input.request.id,
					},
					detached: true,
					stdio: ["ignore", output.fd, output.fd],
				},
			);
			let exitReason: string | undefined;
			const exited = new Promise<void>((resolveExit) => {
				child.once("error", (error) => {
					exitReason = errorMessage(error);
					resolveExit();
				});
				child.once("exit", (code, signal) => {
					exitReason = `Executor exited before initialization (${signal ? `signal ${signal}` : `code ${code}`})`;
					resolveExit();
				});
			});
			const deadline = Date.now() + this.input.startupTimeoutMs;
			try {
				while (true) {
					const result = await startup.readResult();
					if (result?.status === "ready") return;
					if (exitReason !== undefined)
						throw new Error(
							result?.status === "failed" ? result.error : exitReason,
						);
					if (Date.now() >= deadline)
						throw new Error(
							`Executor did not initialize within ${this.input.startupTimeoutMs}ms`,
						);
					await Promise.race([exited, delay(25)]);
				}
			} catch (error) {
				if (exitReason === undefined && child.pid !== undefined) {
					try {
						if (process.platform === "win32") child.kill("SIGKILL");
						else process.kill(-child.pid, "SIGKILL");
					} catch (killError) {
						if (!isNodeError(killError) || killError.code !== "ESRCH")
							throw killError;
					}
					await exited;
				}
				throw error;
			} finally {
				child.unref();
			}
		} catch (error) {
			const reason = errorMessage(error);
			await startup.fail(reason);
			throw new NornExecutorStartupError({
				runId: input.request.id,
				runRoot: input.runRoot,
				diagnosticsPath: startup.diagnosticsPath,
				reason,
			});
		} finally {
			await output.close();
		}
	}
}
