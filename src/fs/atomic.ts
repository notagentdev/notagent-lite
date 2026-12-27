import { randomUUID } from "node:crypto";
import { type FileHandle, link, open, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export interface AtomicWriteOptions {
	mode?: number;
	signal?: AbortSignal;
	/**
	 * Keep an existing regular file's mode when an explicit mode is omitted. A file with several hard links is written
	 * in place, without the protection against a crash, because a replacement would leave the other names behind.
	 */
	preserveMode?: boolean;
}

type PublishOptions = Pick<AtomicWriteOptions, "mode" | "signal"> & { existingMode?: number };

export interface AtomicCreateResult {
	created: boolean;
	cleanupError?: unknown;
}

async function writeAndClose(file: FileHandle, data: string | Uint8Array, { signal, existingMode }: PublishOptions) {
	try {
		signal?.throwIfAborted();
		await file.writeFile(data, { signal });
		signal?.throwIfAborted();
		// chmod applies the old mode even when the current umask would mask it at open.
		if (existingMode !== undefined) await file.chmod(existingMode);
		signal?.throwIfAborted();
		await file.sync();
	} finally {
		await file.close();
	}
}

async function removeAfterFailure(path: string, error: unknown): Promise<never> {
	try {
		await rm(path, { force: true });
	} catch (cleanupError) {
		throw new AggregateError([error, cleanupError], `Operation and cleanup failed for ${path}`);
	}
	throw error;
}

async function writeTemporary(path: string, data: string | Uint8Array, options: PublishOptions): Promise<string> {
	options.signal?.throwIfAborted();
	const temporary = join(dirname(path), `.notagent-lite-${randomUUID()}.tmp`);
	const file = await open(temporary, "wx", options.existingMode === undefined ? options.mode : 0o600);
	try {
		await writeAndClose(file, data, options);
		options.signal?.throwIfAborted();
		return temporary;
	} catch (error) {
		return removeAfterFailure(temporary, error);
	}
}

function errorCode(error: unknown) {
	return error instanceof Error && "code" in error ? error.code : undefined;
}

export interface RenameIO {
	rename: typeof rename;
	wait: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
}

const renameIO: RenameIO = {
	rename,
	wait: (milliseconds, signal) => delay(milliseconds, undefined, { signal }),
};
const renameBackoff = [25, 50, 100, 200, 400];

export async function renameWithRetry(
	temporary: string,
	path: string,
	{ signal, beforeRename }: { signal?: AbortSignal; beforeRename?: () => Promise<void> } = {},
	io: RenameIO = renameIO,
): Promise<void> {
	let firstError: unknown;
	for (let attempt = 0; ; attempt++) {
		signal?.throwIfAborted();
		if (beforeRename) await beforeRename();
		signal?.throwIfAborted();
		try {
			await io.rename(temporary, path);
			return;
		} catch (error) {
			if (!["EPERM", "EBUSY", "EACCES"].includes(String(errorCode(error)))) throw error;
			firstError ??= error;
			const milliseconds = renameBackoff[attempt];
			if (milliseconds === undefined) throw firstError;
			try {
				await io.wait(milliseconds, signal);
			} catch (waitError) {
				signal?.throwIfAborted();
				throw waitError;
			}
		}
	}
}

async function writeExclusive(path: string, data: string, { mode, signal }: PublishOptions): Promise<boolean> {
	signal?.throwIfAborted();
	let file: FileHandle;
	try {
		file = await open(path, "wx", mode);
	} catch (error) {
		if (errorCode(error) === "EEXIST") return false;
		throw error;
	}
	try {
		// The name is published by open, so cancellation can no longer interrupt the write.
		await writeAndClose(file, data, {});
		return true;
	} catch (error) {
		return removeAfterFailure(path, error);
	}
}

async function existingFile(path: string): Promise<{ mode: number; links: number } | undefined> {
	try {
		const metadata = await stat(path);
		if (!metadata.isFile()) throw new Error(`Cannot replace a non-regular file: ${path}`);
		return { mode: metadata.mode & 0o7777, links: metadata.nlink };
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

export async function writeFileAtomic(
	path: string,
	data: string | Uint8Array,
	options: AtomicWriteOptions = {},
	io?: RenameIO,
): Promise<void> {
	const { mode, signal, preserveMode } = options;
	signal?.throwIfAborted();
	const existing = preserveMode && mode === undefined ? await existingFile(path) : undefined;
	if (existing && existing.links > 1) {
		signal?.throwIfAborted();
		// Opening empties the file, so cancellation can no longer interrupt the write.
		return writeAndClose(await open(path, "w"), data, {});
	}
	const temporary = await writeTemporary(path, data, { mode, signal, existingMode: existing?.mode });
	try {
		await renameWithRetry(temporary, path, { signal }, io);
	} catch (error) {
		await removeAfterFailure(temporary, error);
	}
}

/** Create an absent file exclusively. On filesystems without hard links, readers may see it during the write. */
export async function createFileAtomic(
	path: string,
	data: string,
	options: Pick<AtomicWriteOptions, "mode" | "signal">,
): Promise<AtomicCreateResult> {
	const temporary = await writeTemporary(path, data, options);
	let created: boolean;
	try {
		options.signal?.throwIfAborted();
		try {
			await link(temporary, path);
			created = true;
		} catch (error) {
			const code = errorCode(error);
			if (code === "EEXIST") created = false;
			else if (["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM", "EXDEV"].includes(String(code))) {
				created = await writeExclusive(path, data, options);
			} else throw error;
		}
	} catch (error) {
		return removeAfterFailure(temporary, error);
	}
	try {
		await rm(temporary, { force: true });
		return { created };
	} catch (cleanupError) {
		return { created, cleanupError };
	}
}
