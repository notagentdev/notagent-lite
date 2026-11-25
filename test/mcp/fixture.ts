import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { createMcpLog, McpOAuthCredentialStore, type McpServerConnection } from "../../src/mcp/runtime.ts";

const roots: string[] = [];
afterEach(async () => {
	// The MCP log may still finish a write after a session ended; rm retries a directory that is not empty yet.
	await Promise.all(
		roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })),
	);
});

export async function tempMcpDir() {
	const directory = await mkdtemp(join(tmpdir(), "nal-mcp-"));
	roots.push(directory);
	return directory;
}

export function connectionOptions(directory: string) {
	const log = createMcpLog(directory);
	const credentials = new McpOAuthCredentialStore(directory);
	return { cwd: directory, credentials, log };
}

export async function closeConnection(connection: McpServerConnection, log: ReturnType<typeof createMcpLog>) {
	await connection.close();
	await log.settled();
}
