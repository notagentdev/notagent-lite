import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { type AssertLock, acquireLock } from "../fs/index.ts";

export function hasErrorCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function readOptionalFile(path: string, signal?: AbortSignal): Promise<string | undefined> {
	try {
		return await readFile(path, { encoding: "utf8", signal });
	} catch (error) {
		if (!hasErrorCode(error, "ENOENT")) throw error;
		return undefined;
	}
}

/** The file behind a symlink, so an atomic write replaces that file and not the link. */
export async function linkedFile(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch (error) {
		if (!hasErrorCode(error, "ENOENT")) throw error;
		return path;
	}
}

export function parseJsonObject(content: string): Record<string, unknown> {
	const data: unknown = JSON.parse(content.replace(/^\uFEFF/, ""));
	if (!isRecord(data)) throw new Error("Expected a JSON object");
	return data;
}

export function formatJson(data: object): string {
	return `${JSON.stringify(data, null, 2)}\n`;
}

export async function withFileLock<T>(
	path: string,
	task: (assertHeld: AssertLock) => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	// Resolve the parent only. The destination might be absent or replaced while the lock is held.
	const key = join(await realpath(dirname(path)), basename(path));
	const deadline = Date.now() + 30_000;
	for (;;) {
		signal?.throwIfAborted();
		let run: Awaited<ReturnType<typeof acquireLock>>;
		try {
			run = await acquireLock(key);
		} catch (error) {
			if (!hasErrorCode(error, "ELOCKED") || Date.now() >= deadline) throw error;
			await setTimeout(25 + Math.random() * 25, undefined, { signal });
			continue;
		}
		return run((assertHeld) => {
			signal?.throwIfAborted();
			return task(assertHeld);
		});
	}
}
