import { randomUUID } from "node:crypto";
import { type FileHandle, open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type OutputFileResult = { kind: "saved"; path: string } | { kind: "failed"; error: string };

export class OutputSpool {
	private readonly path: string;
	private handle: FileHandle | undefined;
	private failure: string | undefined;

	constructor(prefix: string, directory: string = tmpdir()) {
		this.path = join(directory, `${prefix}-${randomUUID()}.log`);
	}

	get result(): OutputFileResult {
		return this.failure === undefined ? { kind: "saved", path: this.path } : { kind: "failed", error: this.failure };
	}

	async write(chunks: Buffer[]): Promise<void> {
		if (this.failure !== undefined) return;
		try {
			this.handle ??= await open(this.path, "wx", 0o600);
			for (const chunk of chunks) {
				let offset = 0;
				while (offset < chunk.length) {
					const { bytesWritten } = await this.handle.write(chunk, offset);
					if (bytesWritten === 0) throw new Error("Output file write made no progress");
					offset += bytesWritten;
				}
			}
		} catch (error) {
			await this.fail(error);
		}
	}

	async close(): Promise<void> {
		try {
			await this.handle?.close();
		} catch (error) {
			await this.fail(error);
		}
	}

	async fail(error: unknown): Promise<void> {
		this.failure = error instanceof Error ? error.message : String(error);
		if (!this.handle) return;
		try {
			await this.handle.close();
		} catch (closeError) {
			this.failure += `; closing output file failed: ${String(closeError)}`;
		}
		this.handle = undefined;
		try {
			await unlink(this.path);
		} catch (unlinkError) {
			this.failure += `; removing output file failed: ${String(unlinkError)}`;
		}
	}
}
