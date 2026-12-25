import { type FSWatcher, watch } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname } from "node:path";

const SETTLE_MS = 100;

export type FileChangeKind = "change" | "add" | "unlink";

/** Reports changes of single files. It watches their directories, so a file can be missing or be replaced. */
export class FileWatch {
	readonly #onChange: (path: string, kind: FileChangeKind) => void;
	readonly #onError: (error: unknown) => void;
	readonly #directories = new Map<string, { watcher: FSWatcher; files: Set<string> }>();
	/** The last seen state of each file; undefined for a missing file. */
	readonly #states = new Map<string, Promise<string | undefined>>();
	readonly #timers = new Map<string, NodeJS.Timeout>();

	constructor(onChange: (path: string, kind: FileChangeKind) => void, onError: (error: unknown) => void) {
		this.#onChange = onChange;
		this.#onError = onError;
	}

	/** Replaces the list of watched files. Resolves when the state of each is known. */
	async set(paths: readonly string[]): Promise<void> {
		const wanted = new Set(paths);
		for (const path of this.#states.keys()) {
			if (wanted.has(path)) continue;
			this.#states.delete(path);
			clearTimeout(this.#timers.get(path));
			this.#timers.delete(path);
		}
		for (const [directory, { watcher, files }] of this.#directories) {
			for (const path of files) if (!wanted.has(path)) files.delete(path);
			if (files.size) continue;
			watcher.close();
			this.#directories.delete(directory);
		}
		for (const path of wanted) {
			if (this.#states.has(path)) continue;
			this.#states.set(path, fileState(path));
			this.#watch(dirname(path), path);
		}
		await Promise.all(this.#states.values());
	}

	close(): void {
		for (const { watcher } of this.#directories.values()) watcher.close();
		for (const timer of this.#timers.values()) clearTimeout(timer);
		this.#directories.clear();
		this.#states.clear();
		this.#timers.clear();
	}

	#watch(directory: string, path: string): void {
		const known = this.#directories.get(directory);
		if (known) {
			known.files.add(path);
			return;
		}
		const files = new Set([path]);
		try {
			const watcher = watch(directory, { persistent: false }, (_, name) => {
				for (const file of files) if (name === null || basename(file) === name) this.#schedule(file);
			});
			watcher.on("error", (error) => {
				watcher.close();
				this.#directories.delete(directory);
				this.#onError(error);
			});
			this.#directories.set(directory, { watcher, files });
		} catch (error) {
			// A directory that does not exist holds no file to watch.
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) this.#onError(error);
		}
	}

	/** An editor writes a file in several steps, so the check waits until they are done. */
	#schedule(path: string): void {
		clearTimeout(this.#timers.get(path));
		const timer = setTimeout(() => {
			this.#timers.delete(path);
			void this.#check(path).catch(this.#onError);
		}, SETTLE_MS);
		timer.unref();
		this.#timers.set(path, timer);
	}

	async #check(path: string): Promise<void> {
		const previous = this.#states.get(path);
		if (!previous) return;
		const next = fileState(path);
		this.#states.set(path, next);
		const [before, after] = await Promise.all([previous, next]);
		if (before === after || !this.#states.has(path)) return;
		this.#onChange(path, before === undefined ? "add" : after === undefined ? "unlink" : "change");
	}
}

async function fileState(path: string): Promise<string | undefined> {
	try {
		const { mtimeMs, size, ino } = await stat(path);
		return `${mtimeMs}:${size}:${ino}`;
	} catch {
		return undefined;
	}
}
