import { existsSync, type FSWatcher, watch } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";

const SETTLE_MS = 100;
/** macOS starts to report changes some time after the watcher was created. */
const START_MS = 1_000;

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
			this.#watch(path);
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

	/** Watches the directory of the file or, while that does not exist, the nearest one above it. */
	#watch(path: string): void {
		let directory = dirname(path);
		while (!existsSync(directory) && dirname(directory) !== directory) directory = dirname(directory);
		const known = this.#directories.get(directory);
		if (known) {
			known.files.add(path);
			return;
		}
		const files = new Set([path]);
		const moved = () => !existsSync(directory) || [...files].some((file) => nextExists(directory, file));
		try {
			const watcher = watch(directory, { persistent: false }, (type, name) => {
				// A directory reports its own removal under its own name. It can exist again already.
				const replaced = type === "rename" && name === basename(directory);
				if (replaced || moved()) this.#rewatch(directory);
				else for (const file of files) if (name === null || basename(file) === name) this.#schedule(file);
			});
			watcher.on("error", (error) => {
				// Windows reports the removal as an error.
				if (!existsSync(directory)) {
					this.#rewatch(directory);
					return;
				}
				watcher.close();
				this.#directories.delete(directory);
				this.#onError(error);
			});
			const entry = { watcher, files };
			this.#directories.set(directory, entry);
			// Finds what changed before the first report.
			setTimeout(() => {
				if (this.#directories.get(directory) !== entry) return;
				if (moved()) this.#rewatch(directory);
				else for (const file of files) this.#schedule(file);
			}, START_MS).unref();
		} catch (error) {
			this.#onError(error);
		}
	}

	/** Looks again for the directory to watch for each file of this one. */
	#rewatch(directory: string): void {
		const entry = this.#directories.get(directory);
		if (!entry) return;
		entry.watcher.close();
		this.#directories.delete(directory);
		for (const path of entry.files) {
			this.#watch(path);
			this.#schedule(path);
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

/** Whether a directory between the watched one and the file has appeared. */
function nextExists(directory: string, path: string): boolean {
	const [next, ...rest] = relative(directory, path).split(sep);
	return rest.length > 0 && next !== undefined && existsSync(join(directory, next));
}

async function fileState(path: string): Promise<string | undefined> {
	try {
		const { mtimeMs, size, ino } = await stat(path);
		return `${mtimeMs}:${size}:${ino}`;
	} catch {
		return undefined;
	}
}
