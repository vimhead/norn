import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AGENT_RESPONSE_TOOL_NAME } from "@vimhead.dev/norn-core/agent-protocol";
import { loadIntroduction } from "@vimhead.dev/norn-core/host-introduction";

export function registerNorn(
	pi: ExtensionAPI,
	server: {
		readonly name: string;
		readonly command: string;
		readonly args?: readonly string[];
		readonly env?: Readonly<Record<string, string>>;
	},
): void {
	const { name, command, args, env } = server;
	type Registration = { cwd: string; introduction?: string };
	let registered: Registration | undefined;
	const isWorker = () =>
		pi.getAllTools().some((tool) => tool.name === AGENT_RESPONSE_TOOL_NAME);

	function unregister() {
		if (!registered) return;
		pi.unregisterMcpServer(name);
		registered = undefined;
	}

	pi.on("session_start", async (_event, ctx) => {
		unregister();
		if (!ctx.isProjectTrusted() || isWorker()) return;
		if (pi.getMcpServers().some((server) => server.name === name)) {
			ctx.ui.notify(
				`MCP server ${name} is already registered. Choose a distinct Norn server name.`,
				"warning",
			);
			return;
		}
		pi.registerMcpServer(name, {
			command,
			args: [...(args ?? [])],
			...(env && { env: { ...env } }),
			cwd: ctx.cwd,
			protocol: "2026-07-28",
			description:
				"Use when discovering, running, inspecting or recovering Norn workflows.",
		});
		const session: Registration = { cwd: ctx.cwd };
		registered = session;
		try {
			session.introduction = await loadIntroduction(server, ctx.cwd);
		} catch {
			ctx.ui.notify(
				`Norn introduction unavailable for ${name}. Check the MCP server launch settings and project.inspect, then /reload.`,
				"warning",
			);
		}
	});

	pi.on("session_shutdown", unregister);
	pi.on("before_agent_start", (event, ctx) => {
		if (!registered) return;
		if (isWorker() || registered.cwd !== ctx.cwd || !ctx.isProjectTrusted()) {
			unregister();
			return;
		}
		const { introduction } = registered;
		if (!introduction || event.systemPrompt.includes(introduction)) return;
		return { systemPrompt: `${event.systemPrompt}\n\n${introduction}` };
	});
}
