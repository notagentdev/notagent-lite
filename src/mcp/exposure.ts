import type { McpExposure, McpServerConfig, ToolExposure } from "../extensions/index.ts";

export function getMcpToolExposure(config: McpServerConfig, name: string): McpExposure {
	const overrides = config.toolExposure ?? {};
	const exact = Object.hasOwn(overrides, name) ? overrides[name] : undefined;
	if (exact) return exact;
	for (const [pattern, exposure] of Object.entries(overrides)) {
		if (starMatch(pattern, name)) return exposure;
	}
	return config.exposure ?? "codemode";
}

function starMatch(pattern: string, name: string): boolean {
	const [first, ...parts] = pattern.split("*");
	const last = parts.pop();
	if (first === undefined || last === undefined || !name.startsWith(first) || !name.endsWith(last)) return false;
	let position = first.length;
	const end = name.length - last.length;
	for (const part of parts) {
		const next = name.indexOf(part, position);
		if (next === -1 || next + part.length > end) return false;
		position = next + part.length;
	}
	return position <= end;
}

export function possibleExposures(config: McpServerConfig): Set<McpExposure> {
	return new Set([config.exposure ?? "codemode", ...Object.values(config.toolExposure ?? {})]);
}

export function toToolExposure(exposure: McpExposure): ToolExposure {
	return exposure === "codemode" ? "deferred" : exposure;
}
