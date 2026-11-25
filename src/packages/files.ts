import { readFile, stat } from "node:fs/promises";

export function isMissing(error: unknown): boolean {
	return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

export async function fileStat(path: string) {
	try {
		return await stat(path);
	} catch (error) {
		if (!isMissing(error)) throw error;
		return undefined;
	}
}

export async function readText(path: string) {
	try {
		return (await readFile(path, "utf8")).replace(/^\uFEFF/, "");
	} catch (error) {
		if (!isMissing(error)) throw error;
		return undefined;
	}
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readManifest(path: string) {
	const text = await readText(path);
	if (text === undefined) return undefined;
	const data: unknown = JSON.parse(text);
	if (!isRecord(data)) throw new Error(`Expected a JSON object in ${path}`);
	return data;
}
