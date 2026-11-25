import { lstat, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { checkAbort, hasCode, literalPath } from "./paths.ts";

export async function mutationTarget(path: string, links = 0): Promise<string> {
	try {
		return await realpath(path);
	} catch (error) {
		if (!hasCode(error, "ENOENT")) throw error;
	}
	const parent = dirname(path);
	if (parent === path) return path;
	const entry = await lstat(path).catch((error: unknown) => {
		if (!hasCode(error, "ENOENT")) throw error;
		return undefined;
	});
	if (entry?.isSymbolicLink()) {
		if (links >= 40) throw new Error(`Too many symbolic links: ${path}`);
		return mutationTarget(literalPath(await readlink(path), parent), links + 1);
	}
	return join(await mutationTarget(parent, links), basename(path));
}

async function fileKeys(path: string): Promise<string[]> {
	const canonical = await mutationTarget(literalPath(path, process.cwd()));
	const name = process.platform === "win32" ? canonical.toLowerCase() : canonical;
	const keys = [`path:${name}`];
	try {
		const metadata = await stat(canonical, { bigint: true });
		if (metadata.ino !== 0n) keys.push(`inode:${metadata.dev}:${metadata.ino}`);
	} catch (error) {
		if (!hasCode(error, "ENOENT")) throw error;
	}
	return keys;
}

type Lanes = Map<string, Promise<void>>;

export function createMutationCoordinator() {
	const local: Lanes = new Map();
	const remote = new WeakMap<object, Lanes>();
	return {
		async local<T>(path: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
			checkAbort(signal);
			return withMutationKeys(local, await fileKeys(path), operation, signal);
		},
		remote<T>(adapter: object, path: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
			let lanes = remote.get(adapter);
			if (!lanes) {
				lanes = new Map();
				remote.set(adapter, lanes);
			}
			return withMutationKeys(lanes, [path], operation, signal);
		},
	};
}

export type MutationCoordinator = ReturnType<typeof createMutationCoordinator>;

/** The process-wide mutation coordinator for callers that do not provide their own. */
export const defaultMutationCoordinator = createMutationCoordinator();

/** Serialize a file mutation on the same lane as the default tools and other extension callers. */
export async function withFileMutationQueue<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
	return defaultMutationCoordinator.local(filePath, fn);
}

async function withMutationKeys<T>(
	lanes: Lanes,
	keys: string[],
	operation: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	checkAbort(signal);
	const predecessors = Promise.all(keys.map((key) => lanes.get(key)));
	const release = Promise.withResolvers<void>();
	for (const key of keys) lanes.set(key, release.promise);
	const cancelled = Promise.withResolvers<never>();
	const abort = () => cancelled.reject(new Error("Operation aborted"));
	signal?.addEventListener("abort", abort, { once: true });
	try {
		await Promise.race([predecessors, cancelled.promise]);
		checkAbort(signal);
		return await operation();
	} finally {
		signal?.removeEventListener("abort", abort);
		// A cancelled reservation must still stand behind its predecessors for later callers.
		void predecessors.then(() => {
			for (const key of keys) {
				if (lanes.get(key) === release.promise) lanes.delete(key);
			}
			release.resolve();
		});
	}
}
