export { type ModelInfo, RpcClient, type RpcClientOptions, type RpcEventListener } from "./client.ts";
export type {
	RpcCommand,
	RpcCommandType,
	RpcEvent,
	RpcExtensionError,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcOutput,
	RpcResponse,
	RpcSessionState,
	RpcSlashCommand,
} from "./protocol.ts";
export type { RpcModeOptions } from "./server.ts";

export async function runRpcMode(...args: Parameters<typeof import("./server.ts").runRpcMode>) {
	const { runRpcMode } = await import("./server.ts");
	return runRpcMode(...args);
}
