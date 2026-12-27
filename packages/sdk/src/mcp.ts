import { Console } from "node:console";
import { runApplication, type NornApplication } from "./runtime.ts";

export async function serve(application: NornApplication): Promise<void> {
	await runApplication(application, async (runtime) => {
		globalThis.console = new Console(process.stderr);
		const { serveRuntime } = await import("./internal/mcp-server.ts");
		serveRuntime(runtime);
	});
}
