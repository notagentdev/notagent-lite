import { randomUUID } from "node:crypto";
import { type FileHandle, open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatSize } from "./truncate.ts";

/** A saved file has an `error` when it holds only the start of the output. */
export type OutputFileResult = { kind: "saved"; path: string; error?: string } | { kind: "failed"; error: string };

/** A command can print without end, and nothing else would stop it from filling the disk before its timeout. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;

async function writeAll(file: FileHandle, data: Buffer): Promise<void> {
	let offset = 0;
	while (offset < data.length) {
		const { bytesWritten } = await file.write(data, offset);
		if (bytesWritten === 0) throw new Error("Output file write made no progress");
		offset += bytesWritten;
	}
}

export class OutputSpool {
	private readonly path: string;
	private readonly maxBytes: number;
	private handle: FileHandle | undefined;
	private failure: string | undefined;
	private cut: string | undefined;
	private remaining: number;

	constructor(prefix: string, directory: string = tmpdir(), maxBytes: number = MAX_FILE_BYTES) {
		this.remaining = maxBytes;
		this.maxBytes = maxBytes;
		this.path = join(directory, `${prefix}-${randomUUID()}.log`);
	}

	get result(): OutputFileResult {
		if (this.failure !== undefined) return { kind: "failed", error: this.failure };
		return { kind: "saved", path: this.path, ...(this.cut === undefined ? {} : { error: this.cut }) };
	}

	async write(chunks: Buffer[]): Promise<void> {
		if (this.failure !== undefined || this.cut !== undefined) return;
		try {
			this.handle ??= await open(this.path, "wx", 0o600);
			for (const chunk of chunks) {
				const kept = chunk.subarray(0, this.remaining);
				await writeAll(this.handle, kept);
				this.remaining -= kept.length;
				if (kept.length === chunk.length) continue;
				this.cut = `Only the first ${formatSize(this.maxBytes)} of the output were saved`;
				await writeAll(this.handle, Buffer.from(`\n[${this.cut}.]\n`));
				return;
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
