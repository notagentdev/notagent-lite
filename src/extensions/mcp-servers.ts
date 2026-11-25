import { validateMcpServerConfig } from "../mcp/validation.ts";
import type { McpServerRegistry, RegisteredMcpServer } from "./types.ts";

export { validateMcpServerConfig };

export class McpServers implements McpServerRegistry {
	private servers = new Map<string, { owner: string; server: RegisteredMcpServer }>();
	private listener?: () => void;

	fork(): McpServers {
		const staged = new McpServers();
		staged.servers = new Map(this.servers);
		return staged;
	}

	register(server: RegisteredMcpServer, owner = server.extensionPath): void {
		const { name, extensionPath } = server;
		const previous = this.servers.get(name);
		if (previous && previous.owner !== owner) {
			throw new Error(`MCP server "${name}" is already registered by extension "${previous.server.extensionPath}"`);
		}
		const namespace = name.replaceAll("-", "_");
		for (const existing of this.servers.keys()) {
			if (existing !== name && existing.replaceAll("-", "_") === namespace) {
				throw new Error(`MCP server "${name}" conflicts with registered server "${existing}"`);
			}
		}
		const config = validateMcpServerConfig(name, server.config);
		if (typeof config === "string") throw new Error(config);
		this.servers.set(name, { owner, server: { name, extensionPath, config } });
		this.listener?.();
	}

	commit(staged: McpServers): void {
		this.servers = new Map(staged.servers);
		this.listener?.();
	}

	unregister(name: string, owner: string): void {
		if (this.servers.get(name)?.owner !== owner) return;
		this.servers.delete(name);
		this.listener?.();
	}

	get(name: string): RegisteredMcpServer | undefined {
		return structuredClone(this.servers.get(name)?.server);
	}

	list(): RegisteredMcpServer[] {
		return structuredClone([...this.servers.values()].map(({ server }) => server));
	}

	owned(owner: string): RegisteredMcpServer[] {
		return structuredClone(
			[...this.servers.values()].filter((entry) => entry.owner === owner).map(({ server }) => server),
		);
	}

	setChangeListener(listener: (() => void) | undefined): void {
		this.listener = listener;
	}
}
