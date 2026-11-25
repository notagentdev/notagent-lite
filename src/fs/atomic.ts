import { randomUUID } from "node:crypto";
import { link, open, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface AtomicWriteOptions {
	mode?: number;
	signal?: AbortSignal;
	/** Keep an existing regular file's mode when an explicit mode is omitted. */
	preserveMode?: boolean;
}

type PublishOptions = Pick<AtomicWriteOptions, "mode" | "signal"> & { existingMode?: number };

async function publishFile(
	path: string,
	data: string | Uint8Array,
	{ mode, signal, existingMode }: PublishOptions,
	publish: (temporary: string, destination: string) => Promise<void>,
	keepTempAfterPublish: boolean,
): Promise<void> {
	signal?.throwIfAborted();
	const temporary = join(dirname(path), `.bpi-${randomUUID()}.tmp`);
	const file = await open(temporary, "wx", existingMode === undefined ? mode : 0o600);
	let published = false;
	try {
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
		signal?.throwIfAborted();
		// Once publication starts, report its actual result even if cancellation arrives.
		await publish(temporary, path);
		published = true;
	} finally {
		if (!published || keepTempAfterPublish) await rm(temporary, { force: true });
	}
}

async function existingFileMode(path: string): Promise<number | undefined> {
	try {
		const metadata = await stat(path);
		if (!metadata.isFile()) throw new Error(`Cannot replace a non-regular file: ${path}`);
		return metadata.mode & 0o7777;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

export async function writeFileAtomic(
	path: string,
	data: string | Uint8Array,
	options: AtomicWriteOptions = {},
): Promise<void> {
	const { mode, signal, preserveMode } = options;
	signal?.throwIfAborted();
	const existingMode = preserveMode && mode === undefined ? await existingFileMode(path) : undefined;
	return publishFile(path, data, { mode, signal, existingMode }, rename, false);
}

/** Publish a complete file only if the destination is absent. */
export async function createFileAtomic(
	path: string,
	data: string,
	options: Pick<AtomicWriteOptions, "mode" | "signal">,
): Promise<void> {
	await publishFile(
		path,
		data,
		options,
		async (temporary, destination) => {
			try {
				await link(temporary, destination);
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
			}
		},
		true,
	);
}
