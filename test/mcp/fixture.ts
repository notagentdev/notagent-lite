import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { createMcpLog, McpOAuthCredentialStore, type McpServerConnection } from "../../src/mcp/runtime.ts";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

export async function tempMcpDir() {
	const directory = await mkdtemp(join(tmpdir(), "notagent-lite-mcp-"));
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
