import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { entryKind, isWithin, pathKey, readOptionalText, resolveResourcePath, warn } from "./discovery.ts";
import type { ContextFile, ResourceDiagnostic } from "./types.ts";

const CONTEXT_NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

function contextPaths(dir: string): string[] {
	return CONTEXT_NAMES.map((name) => join(dir, name));
}

async function loadContextFile(dir: string, diagnostics: ResourceDiagnostic[]): Promise<ContextFile | undefined> {
	for (const path of contextPaths(dir)) {
		if (!(await entryKind(path, diagnostics, true))?.isFile()) continue;
		const content = await readOptionalText(path, diagnostics);
		if (content !== undefined) return { path, content };
	}
	return undefined;
}

function ancestors(cwd: string): string[] {
	const dirs = [cwd];
	for (let dir = cwd; dirname(dir) !== dir; dir = dirname(dir)) dirs.push(dirname(dir));
	return dirs;
}

function projectContextPaths(dirs: string[], agentDir: string): string[] {
	return dirs.filter((dir) => pathKey(dir) !== pathKey(agentDir)).flatMap(contextPaths);
}

export async function getProjectContextPaths(cwd: string, agentDir: string): Promise<string[]> {
	const paths = projectContextPaths(ancestors(resolveResourcePath(cwd)), resolveResourcePath(agentDir));
	// The loader reports inaccessible candidates when automatic context is enabled.
	const found = await Promise.all(
		paths.map(async (path) => ((await entryKind(path, [], true))?.isFile() ? [path] : [])),
	);
	return found.flat();
}

async function reportSkippedContext(paths: string[], diagnostics: ResourceDiagnostic[]): Promise<void> {
	const seen = new Set<string>();
	for (const path of paths) {
		if (!(await entryKind(path, diagnostics, true))?.isFile()) continue;
		try {
			// Case-insensitive filesystems can resolve two candidate spellings to the same file.
			const key = pathKey(await realpath(path));
			if (seen.has(key)) continue;
			seen.add(key);
			warn(diagnostics, path, "Skipped automatic context because the project is untrusted");
		} catch (error) {
			warn(diagnostics, path, error);
		}
	}
}

async function worktreeShadow(
	dirs: string[],
	files: Map<string, ContextFile>,
	diagnostics: ResourceDiagnostic[],
): Promise<string | undefined> {
	for (const dir of dirs) {
		const marker = join(dir, ".git");
		const stat = await entryKind(marker, diagnostics, true);
		if (!stat) continue;
		if (stat.isDirectory()) return undefined;
		if (!stat.isFile()) continue;

		const markerText = (await readOptionalText(marker, diagnostics))?.trim();
		if (!markerText?.startsWith("gitdir: ")) continue;
		const file = files.get(dir);
		if (!file) return undefined;

		const gitDir = resolve(dir, markerText.slice(8).trim());
		if (!(await entryKind(join(gitDir, "HEAD"), diagnostics, true))) return undefined;
		const common = await readOptionalText(join(gitDir, "commondir"), diagnostics);
		if (common === undefined) return undefined;

		const commonDir = resolve(gitDir, common.trim());
		try {
			const root = await realpath(dir);
			const commonGitDir = await realpath(commonDir);
			const main = dirname(commonGitDir);
			if (pathKey(root) === pathKey(main) || !isWithin(main, root)) return undefined;
			const mainMarker = join(main, ".git");
			if (!(await entryKind(mainMarker, diagnostics, true))) return undefined;
			if (pathKey(await realpath(mainMarker)) === pathKey(commonGitDir)) {
				return join(main, basename(file.path));
			}
		} catch (error) {
			warn(diagnostics, commonDir, error);
		}
		return undefined;
	}
	return undefined;
}

export async function loadProjectContextFiles(
	options: {
		cwd: string;
		agentDir: string;
		homeDir?: string;
		projectTrusted?: boolean;
	},
	diagnostics: ResourceDiagnostic[] = [],
): Promise<ContextFile[]> {
	const cwd = resolveResourcePath(options.cwd, undefined, options.homeDir);
	const agentDir = resolveResourcePath(options.agentDir, undefined, options.homeDir);
	const dirs = ancestors(cwd);
	if (!options.projectTrusted) {
		const global = await loadContextFile(agentDir, diagnostics);
		await reportSkippedContext(projectContextPaths(dirs, agentDir), diagnostics);
		return global ? [global] : [];
	}
	const loaded = new Map<string, ContextFile>();
	for (const dir of new Set([agentDir, ...dirs])) {
		const file = await loadContextFile(dir, diagnostics);
		if (file) loaded.set(dir, file);
	}

	const shadow = await worktreeShadow(dirs, loaded, diagnostics);
	const files: ContextFile[] = [];
	const seen = new Set<string>();
	const global = loaded.get(agentDir);
	if (global) {
		files.push(global);
		seen.add(pathKey(global.path));
	}
	for (const dir of dirs.reverse()) {
		const file = loaded.get(dir);
		if (!file || seen.has(pathKey(file.path))) continue;
		if (shadow && basename(shadow) === basename(file.path)) {
			try {
				if (pathKey(join(await realpath(dir), basename(file.path))) === pathKey(shadow)) continue;
			} catch (error) {
				warn(diagnostics, dir, error);
			}
		}
		files.push(file);
		seen.add(pathKey(file.path));
	}
	return files;
}
