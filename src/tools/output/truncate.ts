export const DEFAULT_MAX_LINES = 2000;
export const DEFAULT_MAX_BYTES = 50 * 1024;
export const GREP_MAX_LINE_LENGTH = 500;

export interface TruncationResult {
	content: string;
	truncated: boolean;
	truncatedBy: "lines" | "bytes" | null;
	totalLines: number;
	totalBytes: number;
	outputLines: number;
	outputBytes: number;
	lastLinePartial: boolean;
	firstLineExceedsLimit: boolean;
	maxLines: number;
	maxBytes: number;
}

export interface TruncationOptions {
	maxLines?: number;
	maxBytes?: number;
}

export function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function truncate(content: string, options: TruncationOptions, tail: boolean): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const lines = content ? content.split("\n") : [];
	if (content.endsWith("\n")) lines.pop();
	const totalLines = lines.length;
	const totalBytes = Buffer.byteLength(content);
	const truncated = totalLines > maxLines || totalBytes > maxBytes;
	const result: TruncationResult = {
		content,
		truncated,
		truncatedBy: null,
		totalLines,
		totalBytes,
		outputLines: totalLines,
		outputBytes: totalBytes,
		lastLinePartial: false,
		firstLineExceedsLimit: false,
		maxLines,
		maxBytes,
	};
	if (!truncated) return result;

	const retained: string[] = [];
	let bytes = 0;
	let onlyBlank = true;
	result.truncatedBy = "lines";
	for (let offset = 0; offset < maxLines && offset < totalLines; offset++) {
		const line = lines[tail ? totalLines - 1 - offset : offset] ?? "";
		const separator = offset > 0 ? 1 : 0;
		const lineBytes = Buffer.byteLength(line);
		if (bytes + lineBytes + separator > maxBytes) {
			result.truncatedBy = "bytes";
			const remaining = maxBytes - bytes - separator;
			if (tail && (offset === 0 || (onlyBlank && line.trim() && remaining > 0))) {
				retained.push(utf8Tail(Buffer.from(line), remaining).toString("utf8"));
				result.lastLinePartial = true;
				if (retained.length >= maxLines) result.truncatedBy = "lines";
			}
			break;
		}
		retained.push(line);
		bytes += lineBytes + separator;
		onlyBlank &&= line.trim().length === 0;
	}
	if (!tail && Buffer.byteLength(lines[0] ?? "") > maxBytes) {
		result.firstLineExceedsLimit = true;
		result.truncatedBy = "bytes";
	}
	result.content = (tail ? retained.reverse() : retained).join("\n");
	result.outputBytes = Buffer.byteLength(result.content);
	result.outputLines = retained.length;
	return result;
}

export function truncateHead(content: string, options: TruncationOptions = {}): TruncationResult {
	return truncate(content, options, false);
}

export function truncateTail(content: string, options: TruncationOptions = {}): TruncationResult {
	return truncate(content, options, true);
}

export function utf8Tail(buffer: Buffer, maxBytes: number): Buffer {
	let start = Math.max(0, buffer.length - maxBytes);
	while (start < buffer.length && ((buffer[start] ?? 0) & 0xc0) === 0x80) start++;
	return buffer.subarray(start);
}

export function sliceHead(text: string, maxUnits: number): string {
	const end = Math.max(0, maxUnits);
	const before = text.charCodeAt(end - 1);
	const after = text.charCodeAt(end);
	return text.slice(0, before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff ? end - 1 : end);
}

export function sliceTail(text: string, maxUnits: number): string {
	const start = Math.max(0, text.length - Math.max(0, maxUnits));
	const before = text.charCodeAt(start - 1);
	const after = text.charCodeAt(start);
	return text.slice(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff ? start + 1 : start);
}

export function truncateLine(line: string, maxChars = GREP_MAX_LINE_LENGTH): { text: string; wasTruncated: boolean } {
	if (line.length <= maxChars) return { text: line, wasTruncated: false };
	return { text: `${sliceHead(line, maxChars)}... [truncated]`, wasTruncated: true };
}
