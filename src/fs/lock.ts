import fs, { type Stats } from "node:fs";
import { stat } from "node:fs/promises";
import lockfile, { type LockOptions } from "proper-lockfile";

export type AssertLock = () => Promise<void>;

/** Verify ownership before publishing, including when a lock changes hands between heartbeats. */
export async function acquireLock(key: string, retries?: LockOptions["retries"]) {
	const path = `${key}.lock`;
	let lost: Error | undefined;
	let identity: Stats | undefined;
	const sameDirectory = (current: Stats) =>
		identity &&
		identity.dev === current.dev &&
		identity.ino === current.ino &&
		identity.birthtimeMs === current.birthtimeMs;
	const release = await lockfile.lock(key, {
		realpath: false,
		stale: 30_000,
		retries,
		onCompromised(error) {
			lost = Object.assign(new Error(`File lock was lost: ${key}`, { cause: error }), { code: "ECOMPROMISED" });
		},
		// The library also removes locks synchronously at process exit, possibly before the next heartbeat.
		fs: Object.assign(Object.create(fs), {
			rmdirSync(directory: string) {
				if (!lost && sameDirectory(fs.statSync(directory))) fs.rmdirSync(directory);
			},
		}),
	});
	const assertHeld = async () => {
		if (lost) throw lost;
		try {
			const current = await stat(path);
			identity ??= current;
			if (sameDirectory(current) && !lost) return;
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
		}
		lost ??= Object.assign(new Error(`File lock was lost: ${key}`), { code: "ECOMPROMISED" });
		throw lost;
	};
	const finish = async () => {
		await assertHeld();
		await release();
	};
	await assertHeld();
	return async <T>(task: (assertHeld: AssertLock) => Promise<T>): Promise<T> => {
		let result: T;
		try {
			result = await task(assertHeld);
		} catch (error) {
			try {
				await finish();
			} catch (releaseError) {
				if (!lost) throw new AggregateError([error, releaseError], `Operation and lock release failed: ${key}`);
			}
			throw error;
		}
		await finish();
		return result;
	};
}
