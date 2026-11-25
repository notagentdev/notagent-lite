import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Text } from "@notagent-lite/tui";
import type { SourceInfo } from "../config/index.ts";
import { calculateContextTokens, type SessionEntry } from "../session/index.ts";

export function getPackageDir(): string {
	return dirname(fileURLToPath(new URL("../../package.json", import.meta.url)));
}

export function getDocsPath(): string {
	return fileURLToPath(new URL("../../docs", import.meta.url));
}

export function getLastAssistantUsage(entries: readonly SessionEntry[]) {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type !== "message" || entry.message.role !== "assistant") continue;
		const { stopReason, usage } = entry.message;
		if (stopReason !== "error" && stopReason !== "aborted" && usage && calculateContextTokens(usage) > 0) return usage;
	}
	return undefined;
}

function lineNumber(value: unknown): number | undefined {
	const number = typeof value === "string" && value.trim() ? Number(value) : value;
	return typeof number === "number" && Number.isFinite(number) ? number : undefined;
}

export function formatReadLineRange(offset: unknown, limit: unknown): string {
	if (offset == null && limit == null) return "";
	const start = offset == null ? 1 : lineNumber(offset);
	if (start === undefined) return "";
	if (limit == null) return `:${start}`;
	const count = lineNumber(limit);
	if (count === undefined) return "";
	const end = start + count - 1;
	return end ? `:${start}-${end}` : `:${start}`;
}

export function createSyntheticSourceInfo(
	path: string,
	{
		source,
		scope = "temporary",
		origin = "top-level",
		baseDir,
		changelogPath,
	}: Pick<SourceInfo, "source"> & Partial<Pick<SourceInfo, "scope" | "origin" | "baseDir" | "changelogPath">>,
): SourceInfo {
	return { path, source, scope, origin, baseDir, ...(changelogPath ? { changelogPath } : {}) };
}

export interface VisualTruncateResult {
	visualLines: string[];
	skippedCount: number;
}

export function truncateToVisualLines(
	text: string,
	maxVisualLines: number,
	width: number,
	paddingX = 0,
	keep: "start" | "end" = "end",
): VisualTruncateResult {
	const lines = text ? new Text(text, paddingX, 0).render(width) : [];
	const count = Math.min(Math.max(0, maxVisualLines), lines.length);
	const start = keep === "start" ? 0 : lines.length - count;
	return { visualLines: lines.slice(start, start + count), skippedCount: lines.length - count };
}
