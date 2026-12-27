import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isRecord, withFileLock } from "../config/index.ts";

const MAX_LOG_BYTES = 1024 * 1024;
const MAX_QUEUE = 128;

export function createMcpLog(agentDir: string) {
	const path = join(agentDir, "mcp.log");
	let pending = Promise.resolve();
	let queued = 0;
	let closed = false;
	return {
		path,
		write(
			server: string,
			event: string,
			data: { level?: string; logger?: string; message: string },
			onError: (error: unknown) => void,
		) {
			if (closed) return;
			if (queued >= MAX_QUEUE) {
				if (queued === MAX_QUEUE) {
					queued++;
					pending = pending.finally(() => {
						queued--;
						onError(new Error("MCP log queue is full"));
					});
				}
				return;
			}
			queued++;
			const line = JSON.stringify({
				time: new Date().toISOString(),
				server,
				event,
				level: data.level?.slice(0, 32),
				logger: data.logger?.slice(0, 128),
				message: data.message.slice(0, 8192),
			});
			pending = pending
				.then(async () => {
					if (closed) return;
					await mkdir(dirname(path), { recursive: true, mode: 0o700 });
					await withFileLock(
						path,
						async (assertHeld) => {
							try {
								if ((await stat(path)).size >= MAX_LOG_BYTES) {
									await assertHeld();
									await rename(path, `${path}.1`);
								}
							} catch (error) {
								if (!isRecord(error) || error.code !== "ENOENT") throw error;
							}
							await assertHeld();
							await appendFile(path, `${line}\n`, { mode: 0o600 });
						},
						AbortSignal.timeout(2500),
					);
				})
				.catch(onError)
				.finally(() => {
					queued--;
				});
		},
		settled: () => pending,
		/** Ends the log: lines that have not started to be written are dropped, and nothing new is written. */
		close() {
			closed = true;
		},
	};
}
