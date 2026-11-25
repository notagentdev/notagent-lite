import { randomUUID } from "node:crypto";
import { link, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface AtomicWriteOptions {
	mode?: number;
	signal?: AbortSignal;
}

async function publishFile(
	path: string,
	data: string | Uint8Array,
	{ mode, signal }: AtomicWriteOptions,
	publish: (temporary: string, destination: string) => Promise<void>,
	keepTempAfterPublish: boolean,
): Promise<void> {
	signal?.throwIfAborted();
	const temporary = join(dirname(path), `.bpi-${randomUUID()}.tmp`);
	const file = await open(temporary, "wx", mode);
	let published = false;
	try {
		try {
			await file.writeFile(data);
			await file.sync();
		} finally {
			await file.close();
		}
		signal?.throwIfAborted();
		await publish(temporary, path);
		published = true;
	} finally {
		if (!published || keepTempAfterPublish) await rm(temporary, { force: true });
	}
}

export function writeFileAtomic(
	path: string,
	data: string | Uint8Array,
	options: AtomicWriteOptions = {},
): Promise<void> {
	return publishFile(path, data, options, rename, false);
}

/** Publish a complete file only if the destination is absent. */
export async function createFileAtomic(path: string, data: string, options: AtomicWriteOptions): Promise<void> {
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
