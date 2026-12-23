import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export function checkAbort(signal?: AbortSignal): void {
	if (signal?.aborted) throw new Error("Operation aborted");
}

export function hasCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

export function literalPath(input: string, cwd: string): string {
	if (process.platform === "win32") return resolve(cwd, input);
	if (isAbsolute(input)) return input;
	const base = isAbsolute(cwd) ? cwd : resolve(cwd);
	return input && input !== "." ? `${base}${base.endsWith(sep) ? "" : sep}${input}` : base;
}

export async function localExists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) return false;
		throw error;
	}
}

function expand(input: string): string {
	if (input.startsWith("file://")) return fileURLToPath(input);
	if (input === "~") return homedir();
	if (input.startsWith("~/") || (process.platform === "win32" && input.startsWith("~\\"))) {
		return literalPath(input.slice(2), homedir());
	}
	if (process.platform === "win32") {
		const drive = /^\/(?:(?:cygdrive|mnt)\/)?([a-z])(?:\/(.*))?$/i.exec(input);
		if (drive) return `${drive[1]}:\\${drive[2] ?? ""}`;
	}
	return input;
}

export async function resolveToolPath(
	input: string,
	cwd: string,
	exists: (path: string) => boolean | Promise<boolean> = localExists,
	signal?: AbortSignal,
	create = false,
): Promise<string> {
	checkAbort(signal);
	const literal = literalPath(input, cwd);
	if (await exists(literal)) {
		checkAbort(signal);
		return literal;
	}
	checkAbort(signal);
	// A new file gets the name as given: a leading "@" can be part of it, as in "@types".
	if (create) return literalPath(expand(input), cwd);
	const destination = literalPath(expand(input.startsWith("@") ? input.slice(1) : input), cwd);
	if (destination !== literal) {
		const found = await exists(destination);
		checkAbort(signal);
		if (found) return destination;
	}
	const seen = new Set([literal, destination]);
	const matches: string[] = [];
	for (const spelling of [input, input.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ")]) {
		const expanded = expand(spelling.startsWith("@") ? spelling.slice(1) : spelling);
		const curly = expanded.replaceAll("'", "\u2019");
		for (const candidate of [
			expanded,
			expanded.replace(/ (AM|PM)\b/g, "\u202f$1"),
			expanded.normalize("NFD"),
			curly,
			curly.normalize("NFD"),
			expanded.replaceAll("\u2019", "'").replace(/[\u201c\u201d]/g, '"'),
		]) {
			const absolute = literalPath(candidate, cwd);
			if (seen.has(absolute)) continue;
			seen.add(absolute);
			const found = await exists(absolute);
			checkAbort(signal);
			if (found) {
				matches.push(absolute);
				if (matches.length > 1) throw new Error(`Ambiguous path ${input}. Use an exact filename.`);
			}
		}
	}
	return matches[0] ?? literal;
}

export function slashPath(path: string): string {
	return sep === "/" ? path : path.split(sep).join("/");
}

export function numericLimit(value: number | undefined, fallback: number, minimum = 1): number {
	return Math.min(Number.MAX_SAFE_INTEGER, Math.max(minimum, Math.floor(value ?? fallback) || minimum));
}
