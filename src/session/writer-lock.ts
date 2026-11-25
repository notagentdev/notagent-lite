import type { Stats } from "node:fs";
import { mkdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import lockfile from "proper-lockfile";

export function hasCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

export class SessionBusyError extends Error {
	readonly path: string;

	constructor(path: string, cause: unknown) {
		super(`Session is busy: ${path}`, { cause });
		this.name = "SessionBusyError";
		this.path = path;
	}
}

export async function canonicalJournalPath(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch (error) {
		if (!hasCode(error, "ENOENT")) throw error;
		return join(await realpath(dirname(path)), basename(path));
	}
}

export async function acquireWriter(path: string) {
	await mkdir(dirname(path), { recursive: true });
	const target = await canonicalJournalPath(path);
	const lockPath = `${target}.lock`;
	let compromised: Error | undefined;
	let release: () => Promise<void>;
	try {
		release = await lockfile.lock(target, {
			realpath: false,
			stale: 30_000,
			update: 10_000,
			onCompromised(error) {
				compromised = error;
			},
		});
	} catch (error) {
		if (hasCode(error, "ELOCKED")) throw new SessionBusyError(path, error);
		throw error;
	}
	let identity: Stats;
	try {
		identity = await stat(lockPath);
	} catch (error) {
		if (!compromised && !hasCode(error, "ENOENT")) {
			try {
				await release();
			} catch (releaseError) {
				throw new AggregateError([error, releaseError], `Could not verify or release writer lock: ${path}`);
			}
		}
		throw error;
	}
	const verify = async () => {
		if (compromised) return false;
		try {
			const current = await stat(lockPath);
			return (
				current.dev === identity.dev && current.ino === identity.ino && current.birthtimeMs === identity.birthtimeMs
			);
		} catch (error) {
			if (hasCode(error, "ENOENT")) return false;
			throw error;
		}
	};
	return {
		target,
		async assertHeld() {
			// A stale owner may resume before proper-lockfile's next heartbeat notices the takeover.
			if (!(await verify())) throw compromised ?? new Error(`Session writer lock was lost: ${path}`);
		},
		async release() {
			if (await verify()) await release();
		},
	};
}
