import { execFile } from "node:child_process";
import { type FSWatcher, watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
/** HEAD holds this when the repository keeps its refs in reftable files. */
const REFTABLE_HEAD = "ref: refs/heads/.invalid";

export async function watchGitBranch(
	cwd: string,
	signal: AbortSignal,
	changed: (branch: string | undefined) => void,
	report: (error: unknown) => void,
): Promise<FSWatcher | undefined> {
	let head: string;
	// Git for Windows may start a separate Git process. Let this bounded lookup
	// finish so killing the launcher cannot leave a child holding the workspace.
	const options = process.platform === "win32" ? { cwd, timeout: 2_000 } : { cwd, signal };
	try {
		const { stdout } = await exec("git", ["rev-parse", "--git-path", "HEAD"], options);
		if (signal.aborted) return;
		head = resolve(cwd, stdout.trim());
	} catch (error) {
		if (
			signal.aborted ||
			(error instanceof Error && "code" in error && (error.code === 128 || error.code === "ENOENT"))
		)
			return;
		throw error;
	}
	const readHead = async () => (await readFile(head, { encoding: "utf8", signal })).trim();
	const reftable = (await readHead()) === REFTABLE_HEAD;
	/** The content that HEAD has in a repository without reftable files. */
	const askGit = async () => {
		const reference = await exec("git", ["symbolic-ref", "--quiet", "HEAD"], options).catch((error: unknown) => {
			// This code reports a detached HEAD.
			if (error instanceof Error && "code" in error && error.code === 1) return undefined;
			throw error;
		});
		if (reference) return `ref: ${reference.stdout.trim()}`;
		return (await exec("git", ["rev-parse", "HEAD"], options)).stdout.trim();
	};
	const refresh = async () => {
		const content = await (reftable ? askGit() : readHead());
		if (!signal.aborted)
			changed(
				content.startsWith("ref: refs/heads/")
					? content.slice(16)
					: /^[0-9a-f]{40,64}$/.test(content)
						? content.slice(0, 7)
						: undefined,
			);
	};
	await refresh();
	if (signal.aborted) return;
	let running = Promise.resolve();
	let waiting = false;
	const directory = reftable ? join(dirname(head), "reftable") : dirname(head);
	const watcher = watch(directory, { signal, persistent: false }, (eventType, name) => {
		if (waiting || (!reftable && name && name !== basename(head))) return;
		// Git changes several files at once. One more look after the current one is enough.
		waiting = true;
		running = running
			.then(() => {
				waiting = false;
				return refresh();
			})
			.catch((error: unknown) => {
				if (!signal.aborted) {
					const detail = error instanceof Error ? error.message : String(error);
					report(new Error(`Could not read Git HEAD after ${eventType}: ${detail}`, { cause: error }));
				}
			});
	});
	watcher.on("error", report);
	return watcher;
}
