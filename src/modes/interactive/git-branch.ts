import { execFile } from "node:child_process";
import { type FSWatcher, watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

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
	const refresh = async () => {
		const content = (await readFile(head, { encoding: "utf8", signal })).trim();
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
	const watcher = watch(dirname(head), { signal, persistent: false }, (eventType, name) => {
		if (name && name !== basename(head)) return;
		void refresh().catch((error: unknown) => {
			if (!signal.aborted) {
				const detail = error instanceof Error ? error.message : String(error);
				report(new Error(`Could not read Git HEAD after ${eventType}: ${detail}`, { cause: error }));
			}
		});
	});
	watcher.on("error", report);
	return watcher;
}
