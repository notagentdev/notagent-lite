import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { entryKind, isWithin, pathKey, readOptionalText, resolveResourcePath, warn } from "./discovery.ts";
import type { ContextFile, ResourceDiagnostic } from "./types.ts";

const CONTEXT_NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

async function loadContextFile(dir: string, diagnostics: ResourceDiagnostic[]): Promise<ContextFile | undefined> {
	for (const name of CONTEXT_NAMES) {
		const path = join(dir, name);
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
		for (const dir of dirs) {
			if (pathKey(dir) === pathKey(agentDir)) continue;
			for (const name of CONTEXT_NAMES) {
				const path = join(dir, name);
				if ((await entryKind(path, diagnostics, true))?.isFile())
					warn(diagnostics, path, "Skipped automatic context because the project is untrusted");
			}
		}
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
