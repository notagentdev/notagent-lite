import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type SaveMcpOutput = (data: string | Uint8Array, extension: string) => Promise<string>;

export function createMcpOutputStore() {
	let directory: Promise<string> | undefined;
	let sequence = 0;
	let closing: Promise<void> | undefined;
	const pending = new Set<Promise<string>>();

	const save: SaveMcpOutput = async (data, extension) => {
		if (closing) throw new Error("MCP generation closed");
		const number = ++sequence;
		directory ??= mkdtemp(join(tmpdir(), "notagent-lite-mcp-"));
		const work = directory.then(async (directory) => {
			const path = join(directory, `output-${number}.${extension.replace(/^\./, "")}`);
			await writeFile(path, data, { flag: "wx", mode: 0o600 });
			return path;
		});
		pending.add(work);
		try {
			return await work;
		} finally {
			pending.delete(work);
		}
	};

	return {
		save,
		close() {
			closing ??= (async () => {
				await Promise.allSettled(pending);
				// A scanner or a slow file system can still hold an entry for a moment; rm retries those cases itself.
				if (directory) await rm(await directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
			})();
			return closing;
		},
	};
}
