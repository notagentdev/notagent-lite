import type { Dirent } from "node:fs";
import { opendir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import ignore, { type Ignore } from "ignore";
import { Minimatch } from "minimatch";
import { checkAbort, hasCode, localExists, slashPath } from "./paths.ts";

const MAX_WALK_ENTRIES = 1_000_000;

export async function* directoryEntries(path: string, signal?: AbortSignal): AsyncGenerator<Dirent> {
	checkAbort(signal);
	const directory = await opendir(path);
	try {
		while (true) {
			checkAbort(signal);
			const entry = await directory.read();
			if (!entry) return;
			yield entry;
		}
	} finally {
		await directory.close();
	}
}

/** Whether an error concerns only one path of a search: it is locked, not readable for this user, or gone. */
export function isUnreadable(error: unknown): boolean {
	return ["EACCES", "EPERM", "EBUSY", "ENOENT"].some((code) => hasCode(error, code));
}

interface IgnoreScope {
	root: string;
	rules: Ignore;
}

async function rulesAt(root: string, signal?: AbortSignal): Promise<IgnoreScope | undefined> {
	checkAbort(signal);
	try {
		const text = await readFile(join(root, ".gitignore"), { encoding: "utf8", signal });
		return { root, rules: ignore({ ignorecase: process.platform === "win32" }).add(text) };
	} catch (error) {
		if (isUnreadable(error) || hasCode(error, "EISDIR")) return undefined;
		checkAbort(signal);
		throw error;
	}
}

async function inheritedRules(root: string, signal?: AbortSignal): Promise<IgnoreScope[]> {
	const ancestors: string[] = [];
	const rootIsRepo = await localExists(join(root, ".git"));
	for (let path = dirname(root); !rootIsRepo && path !== root; path = dirname(path)) {
		checkAbort(signal);
		ancestors.push(path);
		if (path === dirname(path) || (await localExists(join(path, ".git")))) break;
	}
	const scopes: IgnoreScope[] = [];
	for (const path of ancestors.reverse()) {
		const scope = await rulesAt(path, signal);
		if (scope) scopes.push(scope);
	}
	return scopes;
}

interface WalkEntry {
	path: string;
	relativePath: string;
	entry: Dirent;
}

/**
 * Depth-first traversal in the filesystem’s directory enumeration order. It calls `onSkip` for each directory below
 * the root that it cannot read.
 */
export async function* walkFiles(root: string, signal?: AbortSignal, onSkip?: () => void): AsyncGenerator<WalkEntry> {
	checkAbort(signal);
	const canonical = await realpath(root);
	const inherited = await inheritedRules(canonical, signal);
	let visited = 0;

	async function* visit(directory: string, scopes: IgnoreScope[]): AsyncGenerator<WalkEntry> {
		const rules = await rulesAt(directory, signal);
		const active = rules ? [...scopes, rules] : scopes;
		for await (const entry of directoryEntries(directory, signal)) {
			if (++visited > MAX_WALK_ENTRIES) throw new Error(`Directory walk limit reached (${MAX_WALK_ENTRIES} entries)`);
			if (entry.name === ".git") continue;
			const path = join(directory, entry.name);
			let ignored = false;
			for (const { root: scopeRoot, rules } of active) {
				const name = slashPath(relative(scopeRoot, path)) + (entry.isDirectory() ? "/" : "");
				const match = rules.test(name);
				if (match.ignored || match.unignored) ignored = match.ignored;
			}
			if (ignored) continue;
			yield { path, relativePath: slashPath(relative(canonical, path)), entry };
			if (!entry.isDirectory()) continue;
			try {
				yield* visit(path, active);
			} catch (error) {
				if (!isUnreadable(error)) throw error;
				onSkip?.();
			}
		}
	}

	yield* visit(canonical, inherited);
}

export function pathGlob(pattern: string, caseInsensitive = false, allowNegation = false) {
	let glob = process.platform === "win32" ? pattern.replaceAll("\\", "/") : pattern;
	glob = glob.replace(/^(!?)(?:\.\/)+/, "$1");
	const positivePattern = allowNegation ? glob.replace(/^!/, "") : glob;
	const matcher = new Minimatch(glob, {
		dot: true,
		matchBase: !positivePattern.includes("/"),
		nocase: caseInsensitive,
		nocomment: true,
		nonegate: !allowNegation,
		noext: true,
	});
	return (path: string, absolute?: string) =>
		matcher.match(isAbsolute(positivePattern) && absolute ? slashPath(absolute) : path);
}
