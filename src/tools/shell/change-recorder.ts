import { rmSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileCaptured } from "../../process/index.ts";
import { movesWorkingTree, onlyReads } from "./command-kind.ts";
import type { FileChange, FileChanges } from "./file-changes.ts";

/** How long a command waits for the snapshot before it, and its result for the one after it. */
const BEFORE_WAIT_MS = 1_000;
const AFTER_WAIT_MS = 2_000;
/** A snapshot that nobody waits for any more may go on this long: it leaves a warm index for the next one. */
const GIT_TIMEOUT_MS = 10_000;
/** Snapshots in a row that failed or came too late before the repository is left alone. */
const MAX_MISSES = 3;
const MAX_FILES = 10;
const MAX_LIST_BYTES = 16 * 1024 * 1024;
const MAX_DIFF_BYTES = 64 * 1024;
const MAX_DIFF_LINES = 400;

/** Variables that would point the snapshot at another repository or index, for example inside a git hook. */
const LOCATION_VARIABLES = new Set([
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_COMMON_DIR",
	"GIT_DIR",
	"GIT_INDEX_FILE",
	"GIT_NAMESPACE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_PREFIX",
	"GIT_WORK_TREE",
]);

export interface ChangeTracker {
	/** The changes since the snapshot before the command; undefined when there are none or they are unknown. */
	finish(signal?: AbortSignal): Promise<FileChanges | undefined>;
	/** Ends the tracking without a result. */
	cancel(): void;
}

/** Private directories of this process, removed when it exits. */
const privateDirectories = new Set<string>();

function removePrivateDirectories(): void {
	for (const directory of privateDirectories) {
		try {
			rmSync(directory, { recursive: true, force: true });
		} catch {
			// The system cleans its temporary directory; an exit handler has nobody to report to.
		}
	}
}

async function createPrivateDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "notagent-lite-changes-"));
	if (!privateDirectories.size) process.once("exit", removePrivateDirectories);
	privateDirectories.add(directory);
	return directory;
}

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv, maxBytes: number, accepted = [0]) {
	const { stdout, stderr, truncated, outcome } = await execFileCaptured("git", args, {
		cwd,
		env,
		timeoutMs: GIT_TIMEOUT_MS,
		maxBytes,
	});
	if (outcome.kind !== "exited" || !accepted.includes(outcome.code)) {
		throw new Error(`git ${args[0]} failed (${outcome.kind}): ${stderr.trim()}`);
	}
	return { stdout, truncated };
}

/** The value, or undefined when it fails, comes too late or the caller gives up. */
async function within<T>(work: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | undefined> {
	if (signal?.aborted) {
		work.catch(() => undefined);
		return undefined;
	}
	const gaveUp = Promise.withResolvers<undefined>();
	const giveUp = () => gaveUp.resolve(undefined);
	const timer = setTimeout(giveUp, ms);
	signal?.addEventListener("abort", giveUp, { once: true });
	try {
		return await Promise.race([work.catch(() => undefined), gaveUp.promise]);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", giveUp);
	}
}

/** Settings given through the environment, which works for filter names with any character. */
function gitSettings(settings: readonly (readonly [string, string])[]): NodeJS.ProcessEnv {
	return Object.fromEntries([
		["GIT_CONFIG_COUNT", String(settings.length)],
		...settings.flatMap(([key, value], index) => [
			[`GIT_CONFIG_KEY_${index}`, key],
			[`GIT_CONFIG_VALUE_${index}`, value],
		]),
	]);
}

/** Turns the hunks of a one-file patch into the edit tool's display diff. */
function displayDiff(patch: string): string | undefined {
	const lines = patch.split("\n");
	const rows: [prefix: string, line: number | undefined, text: string][] = [];
	let oldLine = 0;
	let newLine = 0;
	let inHunk = false;
	for (const line of lines) {
		const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
		if (hunk) {
			oldLine = Number(hunk[1]);
			newLine = Number(hunk[2]);
			if (inHunk || oldLine > 1) rows.push([" ", undefined, "..."]);
			inHunk = true;
		} else if (inHunk) {
			const text = line.slice(1);
			if (line.startsWith("+")) rows.push(["+", newLine++, text]);
			else if (line.startsWith("-")) rows.push(["-", oldLine++, text]);
			else if (line.startsWith(" ")) {
				rows.push([" ", oldLine++, text]);
				newLine++;
			}
		}
	}
	if (!rows.length || rows.length > MAX_DIFF_LINES) return undefined;
	const width = String(Math.max(oldLine, newLine)).length;
	return rows.map(([prefix, line, text]) => `${prefix}${String(line ?? "").padStart(width)} ${text}`).join("\n");
}

/**
 * Snapshots of one repository's working tree as Git trees. The index and the objects are written to a private
 * temporary directory, so the repository, its index and its locks stay untouched. The private index keeps the file
 * times, so a snapshot reads only the files that changed since the last one.
 */
class RepositorySnapshots {
	private readonly root: string;
	private readonly env: NodeJS.ProcessEnv;
	private queue: Promise<unknown> = Promise.resolve();
	private waiting?: Promise<string>;

	private constructor(root: string, env: NodeJS.ProcessEnv) {
		this.root = root;
		this.env = env;
	}

	static async open(root: string, index: string, objects: string, env: NodeJS.ProcessEnv) {
		const directory = await createPrivateDirectory();
		const ownObjects = join(directory, "objects");
		await mkdir(join(ownObjects, "info"), { recursive: true });
		await writeFile(join(ownObjects, "info", "alternates"), `${objects}\n`);
		const ownIndex = join(directory, "index");
		await copyFile(index, ownIndex).catch((error: NodeJS.ErrnoException) => {
			// A repository without a first `git add` has no index yet.
			if (error.code !== "ENOENT") throw error;
		});
		const filters = await git(
			root,
			["config", "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process|required)$"],
			env,
			MAX_LIST_BYTES,
			[0, 1],
		);
		return new RepositorySnapshots(root, {
			...env,
			GIT_INDEX_FILE: ownIndex,
			GIT_OBJECT_DIRECTORY: ownObjects,
			...gitSettings([
				["core.fsmonitor", "false"],
				["core.hooksPath", join(directory, "hooks")],
				["core.safecrlf", "false"],
				// A split index would write its shared part into the repository.
				["core.splitIndex", "false"],
				// Filters such as Git LFS run programs and write into the repository.
				...filters.stdout
					.split("\0")
					.filter(Boolean)
					.map((key) => [key, key.endsWith(".required") ? "false" : ""] as const),
			]),
		});
	}

	/**
	 * The tree of the working files, tracked and untracked but not ignored. Snapshots run one at a time; callers that
	 * ask while one still waits for its turn share it.
	 */
	take(): Promise<string> {
		if (this.waiting) return this.waiting;
		const next = this.queue.then(async () => {
			this.waiting = undefined;
			// Exit code 1 means that some paths could not be added, such as a nested repository without a commit.
			await git(this.root, ["add", "--all", "--ignore-errors"], this.env, MAX_DIFF_BYTES, [0, 1]);
			return (await git(this.root, ["write-tree", "--missing-ok"], this.env, MAX_DIFF_BYTES)).stdout.trim();
		});
		this.waiting = next;
		this.queue = next.catch(() => undefined);
		return next;
	}

	async compare(before: string, after: string): Promise<FileChanges | undefined> {
		const list = await this.diff(before, after, ["-z", "--name-status"], [], MAX_LIST_BYTES);
		const fields = list.stdout.split("\0");
		const found: { path: string; status: FileChange["status"] }[] = [];
		for (let index = 0; index + 1 < fields.length; index += 2) {
			const status = fields[index];
			found.push({
				path: fields[index + 1] ?? "",
				status: status === "A" ? "created" : status === "D" ? "deleted" : "modified",
			});
		}
		if (!found.length) return undefined;
		const shown = found.slice(0, MAX_FILES);
		const [counts, diffs] = await Promise.all([
			this.lineCounts(
				before,
				after,
				shown.map(({ path }) => path),
			),
			Promise.all(shown.map(({ path }) => this.fileDiff(before, after, path))),
		]);
		return {
			files: shown.map(({ path, status }, index) => {
				const diff = diffs[index];
				return { path: resolve(this.root, path), status, ...counts.get(path), ...(diff ? { diff } : {}) };
			}),
			...(found.length > shown.length ? { moreFiles: found.length - shown.length } : {}),
		};
	}

	private diff(before: string, after: string, options: string[], paths: string[], maxBytes: number) {
		return git(
			this.root,
			["--literal-pathspecs", "diff-tree", "-r", "--no-renames", ...options, before, after, "--", ...paths],
			this.env,
			maxBytes,
		);
	}

	private async lineCounts(before: string, after: string, paths: string[]) {
		const { stdout } = await this.diff(before, after, ["-z", "--numstat"], paths, MAX_LIST_BYTES);
		const counts = new Map<string, Pick<FileChange, "added" | "removed">>();
		for (const entry of stdout.split("\0")) {
			const match = /^(\d+)\t(\d+)\t([\s\S]+)$/.exec(entry);
			if (match?.[3]) counts.set(match[3], { added: Number(match[1]), removed: Number(match[2]) });
		}
		return counts;
	}

	private async fileDiff(before: string, after: string, path: string): Promise<string | undefined> {
		const options = ["--patch", "--unified=3", "--no-color", "--no-ext-diff", "--no-textconv"];
		const { stdout, truncated } = await this.diff(before, after, options, [path], MAX_DIFF_BYTES);
		return truncated ? undefined : displayDiff(stdout);
	}
}

interface TrackedRepository {
	/** Absent before the first command and after a failure, which starts over with a new private directory. */
	snapshots?: Promise<RepositorySnapshots>;
	misses: number;
	running: Set<{ shared: boolean }>;
}

/** Waits a limited time for a snapshot and counts the ones that failed or came too late. */
async function snapshot(repository: TrackedRepository, tree: Promise<string>, ms: number, signal?: AbortSignal) {
	const result = await within(tree, ms, signal);
	if (result) repository.misses = 0;
	else if (!signal?.aborted) repository.misses++;
	return result;
}

/**
 * Finds the files that a shell command changed by comparing a snapshot of the repository before the command with one
 * after it. It never fails a command: without a repository, or when Git is too slow, there is no result.
 */
export class ChangeRecorder {
	private readonly repositories = new Map<string, TrackedRepository>();

	async begin(command: string, cwd: string, signal?: AbortSignal): Promise<ChangeTracker | undefined> {
		if (signal?.aborted || onlyReads(command)) return undefined;
		const env: NodeJS.ProcessEnv = {
			...Object.fromEntries(Object.entries(process.env).filter(([key]) => !LOCATION_VARIABLES.has(key.toUpperCase()))),
			GIT_NO_LAZY_FETCH: "1",
			GIT_OPTIONAL_LOCKS: "0",
			GIT_TERMINAL_PROMPT: "0",
		};
		const paths = ["--show-toplevel", "--git-path", "index", "--git-path", "objects"];
		const located = await within(
			git(cwd, ["rev-parse", "--path-format=absolute", ...paths], env, MAX_DIFF_BYTES),
			BEFORE_WAIT_MS,
			signal,
		);
		const [root, index, objects] = located?.stdout.split(/\r?\n/) ?? [];
		if (!root || !index || !objects) return undefined;

		const repository = this.repositories.get(root) ?? { misses: 0, running: new Set() };
		this.repositories.set(root, repository);
		if (repository.misses >= MAX_MISSES) return undefined;
		repository.snapshots ??= RepositorySnapshots.open(root, index, objects, env);
		const opened = repository.snapshots;
		const run = { shared: repository.running.size > 0 };
		for (const other of repository.running) other.shared = true;
		repository.running.add(run);
		const cancel = () => void repository.running.delete(run);

		const first = opened.then((snapshots) => snapshots.take());
		first.catch(() => {
			if (repository.snapshots === opened) repository.snapshots = undefined;
		});
		const before = await snapshot(repository, first, BEFORE_WAIT_MS, signal);
		if (!before) {
			cancel();
			return undefined;
		}
		const snapshots = await opened;
		const gitStep = movesWorkingTree(command);
		return {
			cancel,
			async finish(abort) {
				try {
					const after = await snapshot(repository, snapshots.take(), AFTER_WAIT_MS, abort);
					if (!after || after === before) return undefined;
					const changes = await within(snapshots.compare(before, after), AFTER_WAIT_MS, abort);
					if (!changes) return undefined;
					return { ...changes, ...(gitStep ? { gitStep } : {}), ...(run.shared ? { shared: true } : {}) };
				} finally {
					cancel();
				}
			},
		};
	}
}
