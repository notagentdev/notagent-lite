import type { Readable } from "node:stream";

export const maxRpcFrameBytes = 1024 * 1024;

interface JsonlHandlers {
	line: (line: string) => void;
	oversized: () => void;
	invalidUtf8?: () => void;
	end: () => void;
	error: (error: Error) => void;
}

export function attachJsonlReader(input: Readable, handlers: JsonlHandlers, limit = maxRpcFrameBytes): () => void {
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	let active = true;
	let parts: Buffer[] = [];
	let bytes = 0;
	let oversized = false;

	function append(part: Buffer): void {
		if (oversized || !part.length) return;
		bytes += part.length;
		if (bytes > limit) {
			oversized = true;
			parts = [];
			handlers.oversized();
			return;
		}
		parts.push(part);
	}

	function finish(): void {
		const frame = !oversized && bytes ? Buffer.concat(parts, bytes) : undefined;
		parts = [];
		bytes = 0;
		oversized = false;
		if (!frame) return;
		let line: string;
		try {
			line = decoder.decode(frame).replace(/\r$/, "");
		} catch (error) {
			if (handlers.invalidUtf8) handlers.invalidUtf8();
			else handlers.error(new Error("Invalid UTF-8 in JSONL frame", { cause: error }));
			return;
		}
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
