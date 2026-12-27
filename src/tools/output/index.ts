import { StringDecoder } from "node:string_decoder";
import { compactShellText } from "./shell-preview.ts";
import { type OutputFileResult, OutputSpool } from "./spool.ts";
import { StructuredOutput } from "./structured.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, type TruncationResult, truncateTail, utf8Tail } from "./truncate.ts";

export type { OutputFileResult } from "./spool.ts";
export * from "./truncate.ts";

export interface OutputAccumulatorOptions {
	maxLines?: number;
	maxBytes?: number;
	tempFilePrefix?: string;
	tempDirectory?: string;
	maxFileBytes?: number;
	structuredMaxBytes?: number;
	compactPreview?: boolean;
}

export interface OutputSnapshot {
	headAndTail?: boolean;
	content: string;
	truncation: TruncationResult;
	fullOutputFile?: OutputFileResult;
}

export type OutputStream = "stdout" | "stderr";

export class OutputAccumulator {
	private readonly maxBytes: number;
	private readonly maxLines: number;
	private readonly retainedBytes: number;
	private readonly structured: StructuredOutput | undefined;
	private readonly preview?: StructuredOutput;
	private readonly prefix: string;
	private readonly directory: string | undefined;
	private readonly maxFileBytes: number | undefined;
	private readonly decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
	private raw: Buffer[] = [];
	private rawBytes = 0;
	private tailText = "";
	private tailBytes = 0;
	private clippedNonblank = false;
	private totalBytes = 0;
	private newlines = 0;
	private spool: OutputSpool | undefined;
	private finished = false;
	private writes = Promise.resolve();
	private pendingBytes = 0;
	private spoolFailed = false;

	constructor(options: OutputAccumulatorOptions = {}) {
		this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
		this.maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
		this.structured =
			options.structuredMaxBytes === undefined ? undefined : new StructuredOutput(options.structuredMaxBytes);
		if (options.compactPreview) this.preview = new StructuredOutput(this.maxBytes);
		this.retainedBytes = this.maxBytes + 4;
		this.prefix = options.tempFilePrefix ?? "notagent-lite-output";
		this.directory = options.tempDirectory;
		this.maxFileBytes = options.maxFileBytes;
	}

	private record(text: string) {
		if (!text) return;
		const bytes = Buffer.byteLength(text);
		this.totalBytes += bytes;
		this.tailBytes += bytes;
		this.tailText += text;
		for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) this.newlines++;
		if (this.tailBytes > 2 * this.retainedBytes) {
			const buffer = Buffer.from(this.tailText);
			const suffix = utf8Tail(buffer, this.retainedBytes + 3);
			const discarded = buffer.subarray(0, buffer.length - suffix.length);
			const newline = discarded.lastIndexOf(10);
			this.clippedNonblank =
				Boolean(
					discarded
						.subarray(newline + 1)
						.toString("utf8")
						.trim(),
				) ||
				(newline === -1 && this.clippedNonblank);
			this.tailText = suffix.toString("utf8");
			this.tailBytes = suffix.length;
		}
	}

	private get totalLines() {
		return this.newlines + (this.tailText && !this.tailText.endsWith("\n") ? 1 : 0);
	}

	private get needsSpool() {
		return this.rawBytes > this.maxBytes || this.totalBytes > this.maxBytes || this.totalLines > this.maxLines;
	}

	private spill(chunks: Buffer[], bytes: number): Promise<void> {
		this.spool ??= new OutputSpool(this.prefix, this.directory, this.maxFileBytes);
		const spool = this.spool;
		if (this.spoolFailed) return this.writes;
		// Older custom operations can ignore the onData return value. Bound their write queue
		// and keep decoding for the preview even if they outrun the spool.
		if (this.pendingBytes > 0 && this.pendingBytes + bytes > 1024 * 1024) {
			this.spoolFailed = true;
			this.writes = this.writes.then(() => spool.fail(new Error("Output producer exceeded the write queue")));
			return this.writes;
		}
		this.pendingBytes += bytes;
		this.writes = this.writes.then(async () => {
			await spool.write(chunks);
			this.pendingBytes -= bytes;
		});
		return this.writes;
	}

	/** Await the append before advancing the producer to keep disk writes backpressured. */
	append(data: Buffer, stream: OutputStream = "stdout"): Promise<void> {
		if (this.finished) throw new Error("Cannot append after finishing output");
		if (data.length === 0) return this.writes;
		this.rawBytes += data.length;
		this.preview?.append(data, stream);
		this.structured?.append(data, stream);
		this.record(this.decoders[stream].write(data));
		if (this.spool) return this.spill([data], data.length);
		this.raw.push(data);
		if (!this.needsSpool) return this.writes;
		const chunks = this.raw;
		this.raw = [];
		return this.spill(chunks, this.rawBytes);
	}

	/** Keep the entire log, even when the output would fit in the preview. */
	saveFullOutput(): Promise<void> {
		if (this.spool) return this.writes;
		if (this.finished) throw new Error("Cannot save full output after finishing");
		const chunks = this.raw;
		this.raw = [];
		return this.spill(chunks, this.rawBytes);
	}

	get totalOutputBytes(): number {
		return this.rawBytes;
	}

	async finish(): Promise<void> {
		if (this.finished) return;
		this.finished = true;
		this.record(this.decoders.stdout.end());
		this.record(this.decoders.stderr.end());
		if (!this.spool && this.needsSpool) await this.spill(this.raw, this.rawBytes);
		this.raw = [];
		await this.writes;
		await this.spool?.close();
	}

	snapshot(): OutputSnapshot {
		// A clipped prefix can determine whether the first retained line is blank. This marker
		// lies before the byte budget and only influences that classification.
		const tail = this.clippedNonblank ? `x${this.tailText}` : this.tailText;
		const truncation = truncateTail(tail, { maxBytes: this.maxBytes, maxLines: this.maxLines });
		truncation.totalBytes = this.totalBytes;
		truncation.totalLines = this.totalLines;
		return { content: truncation.content, truncation, fullOutputFile: this.spool?.result };
	}

	finalSnapshot(): OutputSnapshot {
		const snapshot = this.snapshot();
		if (!this.preview || !this.needsSpool) return snapshot;
		const text = compactShellText(this.preview.result().content, this.maxLines);
		return {
			...snapshot,
			content: text,
			headAndTail: true,
			truncation: {
				...snapshot.truncation,
				truncated: true,
				truncatedBy: this.rawBytes > this.maxBytes ? "bytes" : "lines",
				content: text,
				outputLines: text.split("\n").length,
				outputBytes: Buffer.byteLength(text),
				lastLinePartial: false,
			},
		};
	}

	readFullOutput(): { content: string; truncated: boolean } {
		const structured = this.structured?.result();
		if (structured) return structured;
		const { content, truncation } = this.snapshot();
		return { content, truncated: truncation.truncated };
	}
}

/** Each pipe pauses while its current chunk is persisted. The raw file records chunk arrival order. */
export async function consumeOutput(
	pipes: { stdout: NodeJS.ReadableStream; stderr: NodeJS.ReadableStream },
	append: (chunk: Buffer, stream: OutputStream) => void | Promise<void>,
): Promise<void> {
	let pending = Promise.resolve();
	const consume = async (stream: OutputStream) => {
		const iterator = pipes[stream][Symbol.asyncIterator]();
		while (true) {
			const next = await iterator.next().catch((error: unknown) => {
				if (error instanceof Error && "code" in error && error.code === "ERR_STREAM_PREMATURE_CLOSE") {
					return { done: true, value: undefined };
				}
				throw error;
			});
			if (next.done) return;
			const chunk: unknown = next.value;
			if (!Buffer.isBuffer(chunk)) throw new TypeError("Expected binary shell output");
			pending = pending.then(() => append(chunk, stream));
			await pending;
		}
	};
	await Promise.all([consume("stdout"), consume("stderr")]);
}
