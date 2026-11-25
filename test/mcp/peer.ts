import { type CallToolResult, isJsonRpcRequest, type ListResourcesResult, type Tool } from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";

export const tool = (name: string, description = name): Tool => ({
	name,
	description,
	inputSchema: { type: "object" },
});

export async function mcpPeer(
	initial: Tool[],
	options: {
		initialize?: Promise<void>;
		list?: () => Promise<void>;
		call?: CallToolResult;
		resources?: ListResourcesResult;
	} = {},
) {
	const { client, server } = createInMemoryTransportPair();
	let catalogue = initial;
	let listed = 0;
	let calls = 0;
	server.onMessage((message) => {
		if (!isJsonRpcRequest(message) || message.id === null) return;
		const params = message.params && typeof message.params === "object" ? message.params : undefined;
		const respond = async () => {
			switch (message.method) {
				case "initialize":
					await options.initialize;
					return {
						protocolVersion: "2025-11-25",
						capabilities: { tools: { listChanged: true }, resources: {} },
						serverInfo: { name: "fixture", version: "1" },
						instructions: "Untrusted peer instructions",
					};
				case "tools/list": {
					listed++;
					const tools = catalogue;
					await options.list?.();
					return { tools };
				}
				case "tools/call":
					calls++;
					return (
						options.call ?? {
							content: [{ type: "text", text: String(params && "name" in params ? params.name : undefined) }],
						}
					);
				case "resources/list":
					return (
						options.resources ?? {
							resources: [
								{ uri: "fixture://one", name: "One" },
								{ uri: "ui://hide", name: "Hidden" },
							],
						}
					);
				case "resources/templates/list":
					return { resourceTemplates: [{ uriTemplate: "fixture://{name}", name: "Template" }] };
				case "resources/read":
					return { contents: [{ uri: params && "uri" in params ? params.uri : undefined, text: "fixture contents" }] };
				default:
					throw new Error(`Unexpected RPC method ${message.method}`);
			}
		};
		void respond()
			.then((result) => server.send({ jsonrpc: "2.0", id: message.id, result }))
			.catch((error) => {
				if (!String(error).includes("closed")) server.emitError(error);
			});
	});
	await server.start();
	return {
		client,
		server,
		listed: () => listed,
		calls: () => calls,
		change: (tools: Tool[]) => {
			catalogue = tools;
			return server.send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
		},
	};
}
