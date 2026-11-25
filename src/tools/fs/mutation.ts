import { lstat, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { hasCode, literalPath } from "./paths.ts";

const lanes = new Map<string, Promise<void>>();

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

export async function withFileMutationQueue<T>(absolutePath: string, operation: () => Promise<T>): Promise<T> {
	return withMutationKeys(await fileKeys(absolutePath), operation);
}

/** Remote operations have no filesystem identity API. Use the supplied absolute spelling. */
export function withRemoteMutation<T>(absolutePath: string, operation: () => Promise<T>): Promise<T> {
	return withMutationKeys([`remote:${absolutePath}`], operation);
}

async function withMutationKeys<T>(keys: string[], operation: () => Promise<T>): Promise<T> {
	const pending = keys.map((key) => lanes.get(key));
	const release = Promise.withResolvers<void>();
	for (const key of keys) lanes.set(key, release.promise);
	try {
		await Promise.all(pending);
		return await operation();
	} finally {
		for (const key of keys) {
			if (lanes.get(key) === release.promise) lanes.delete(key);
		}
		release.resolve();
	}
}
