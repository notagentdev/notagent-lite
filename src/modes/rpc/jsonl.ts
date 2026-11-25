import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

export const maxRpcFrameBytes = 1024 * 1024;

interface JsonlHandlers {
	line: (line: string) => void;
	oversized: () => void;
	end: () => void;
	error: (error: Error) => void;
}

export function attachJsonlReader(input: Readable, handlers: JsonlHandlers, limit = maxRpcFrameBytes): () => void {
	const decoder = new StringDecoder("utf8");
	let active = true;
	let parts: string[] = [];
	let bytes = 0;
	let oversized = false;

	function append(part: Buffer): void {
		if (oversized || !part.length) return;
		bytes += part.length;
		if (bytes > limit) {
			oversized = true;
			parts = [];
			decoder.end();
			handlers.oversized();
			return;
		}
		const decoded = decoder.write(part);
		if (decoded) parts.push(decoded);
	}

	function finish(): void {
		const line = oversized ? "" : (parts.join("") + decoder.end()).replace(/\r$/, "");
		parts = [];
		bytes = 0;
		oversized = false;
		if (line) handlers.line(line);
	}

	function onData(chunk: Buffer | string): void {
		const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
		let start = 0;
		while (active && start < buffer.length) {
			const end = buffer.indexOf(10, start);
			append(buffer.subarray(start, end < 0 ? buffer.length : end));
			if (end < 0 || !active) return;
			finish();
			start = end + 1;
		}
	}

	function detach(): void {
		active = false;
		input.off("data", onData);
		input.off("end", onEnd);
		input.off("close", onClose);
		input.off("error", onError);
		input.pause();
	}

	function onEnd(): void {
		finish();
		if (!active) return;
		detach();
		handlers.end();
	}

	function onClose(): void {
		if (input.readableEnded) return;
		onError(new Error("JSONL input closed before EOF"));
	}

	function onError(error: Error): void {
		detach();
		handlers.error(error);
	}

	input.on("end", onEnd);
	input.on("close", onClose);
	input.on("error", onError);
	input.on("data", onData);
	if (input.readableEnded || input.destroyed) {
		queueMicrotask(() => {
			if (!active) return;
			if (input.readableEnded) onEnd();
			else onClose();
		});
	}
	return detach;
}
