import { StringDecoder } from "node:string_decoder";
import type { OutputStream } from "./index.ts";

interface Chunk {
	data: Buffer;
	stream: OutputStream;
}

function decode(chunks: Iterable<Chunk | undefined>[], boundary: "all" | "head" | "tail"): string {
	const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
	const started = { stdout: boundary !== "tail", stderr: boundary !== "tail" };
	let output = "";
	for (const group of chunks) {
		for (const chunk of group) {
			if (!chunk) continue;
			const { stream, data } = chunk;
			let offset = 0;
			if (!started[stream]) {
				// The byte window can begin mid-character on either pipe.
				while (offset < data.length && ((data[offset] ?? 0) & 0xc0) === 0x80) offset++;
				if (offset === data.length) continue;
				started[stream] = true;
			}
			output += decoders[stream].write(data.subarray(offset));
		}
	}
	if (boundary !== "head") output += decoders.stdout.end() + decoders.stderr.end();
	return output;
}

/** Retains a raw head and tail so structured output has a byte budget even for invalid UTF-8. */
export class StructuredOutput {
	private readonly limit: number;
	private readonly headLimit: number;
	private readonly tailLimit: number;
	private readonly head: Chunk[] = [];
	private tail: (Chunk | undefined)[] = [];
	private firstTail = 0;
	private tailBytes = 0;
	private totalBytes = 0;

	constructor(limit: number) {
		this.limit = limit;
		this.headLimit = Math.floor(limit / 2);
		this.tailLimit = limit - this.headLimit;
	}

	append(data: Buffer, stream: OutputStream) {
		const headBytes = Math.min(data.length, Math.max(0, this.headLimit - this.totalBytes));
		this.totalBytes += data.length;
		if (headBytes > 0) this.head.push({ data: Buffer.from(data.subarray(0, headBytes)), stream });
		const remaining = data.subarray(headBytes);
		if (remaining.length === 0) return;
		if (remaining.length >= this.tailLimit) {
			this.tail = [{ data: Buffer.from(remaining.subarray(remaining.length - this.tailLimit)), stream }];
			this.firstTail = 0;
			this.tailBytes = this.tailLimit;
			return;
		}
		this.tail.push({ data: Buffer.from(remaining), stream });
		this.tailBytes += remaining.length;
		while (this.tailBytes > this.tailLimit) {
			const first = this.tail[this.firstTail];
			if (!first) break;
			const remove = Math.min(first.data.length, this.tailBytes - this.tailLimit);
			this.tailBytes -= remove;
			if (remove === first.data.length) {
				this.tail[this.firstTail] = undefined;
				this.firstTail++;
			} else {
				first.data = first.data.subarray(remove);
			}
		}
		if (this.firstTail > 1024 && this.firstTail * 2 > this.tail.length) {
			this.tail = this.tail.slice(this.firstTail);
			this.firstTail = 0;
		}
	}

	result(): { content: string; truncated: boolean } {
		if (this.totalBytes <= this.limit) {
			return { content: decode([this.head, this.tail], "all"), truncated: false };
		}
		const head = decode([this.head], "head");
		const tail = decode([this.tail], "tail");
		return {
			content: `${head}\n\n[... ${this.totalBytes - this.limit} bytes omitted ...]\n\n${tail}`,
			truncated: true,
		};
	}
}
