import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, expandHome, getPiCompatibilityPaths } from "../config/index.ts";
import type { SourceInfo } from "../config/types.ts";
import { stripBom } from "./frontmatter.ts";
import type { PathMetadata, ResourceDiagnostic } from "./types.ts";

export type ResourceDirectory = "skills" | "prompts";

export interface DiscoveryOptions {
	cwd: string;
	agentDir: string;
	projectTrusted?: boolean;
	homeDir?: string;
}

export interface ResourcePath {
	path: string;
	metadata: PathMetadata;
	optional?: boolean;
	relativeTo?: string;
	homeDir?: string;
}

export function resolveResourcePath(path: string, base?: string, home?: string): string {
	const expanded = expandHome(path, home);
	const local = expanded.startsWith("file://") ? fileURLToPath(expanded) : expanded;
	return base === undefined ? resolve(local) : resolve(base, local);
}

export function isMissing(error: unknown): boolean {
	return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

export function warn(diagnostics: ResourceDiagnostic[], path: string, error: unknown): void {
	diagnostics.push({ type: "warning", path, message: error instanceof Error ? error.message : String(error) });
}

export function pathKey(path: string): string {
	return process.platform === "win32" ? path.toLowerCase() : path;
}

export function isWithin(root: string, path: string): boolean {
	const tail = relative(root, path);
	return tail !== ".." && !tail.startsWith(`..${sep}`) && !isAbsolute(tail);
}

export function conventionalPaths(options: DiscoveryOptions, directory: ResourceDirectory): ResourcePath[] {
	const { homeDir = homedir(), projectTrusted = false } = options;
	const cwd = resolveResourcePath(options.cwd, undefined, homeDir);
	const agentDir = resolveResourcePath(options.agentDir, undefined, homeDir);
	const paths: ResourcePath[] = [];
	if (projectTrusted) {
		paths.push(localDirectory(join(cwd, CONFIG_DIR_NAME, directory), "project", "local"));
	}
	paths.push(localDirectory(join(agentDir, directory), "user", "local"));
	const compatibility = getPiCompatibilityPaths({ cwd, homedir: homeDir });
	for (const entry of [...compatibility].reverse()) {
		if (entry.scope === "user" || projectTrusted) {
			paths.push(localDirectory(entry[directory], entry.scope, "pi"));
		}
	}
	return paths;
}

function localDirectory(path: string, scope: SourceInfo["scope"], source: string): ResourcePath {
	return { path, metadata: { scope, source, origin: "top-level" }, optional: true };
}

export function localPaths(
	paths: string[],
	cwd: string,
	metadata: PathMetadata = { source: "local", scope: "temporary", origin: "top-level" },
	homeDir?: string,
): ResourcePath[] {
	return paths.map((path) => ({ path: path.trim(), metadata, relativeTo: cwd, homeDir }));
}

export function sourceInfo(path: string, baseDir: string, metadata: PathMetadata): SourceInfo {
	const { source, scope, origin, changelogPath } = metadata;
	return { path, source, scope, origin, baseDir: metadata.baseDir ?? baseDir, ...(changelogPath && { changelogPath }) };
}

export async function entryKind(path: string, diagnostics: ResourceDiagnostic[], optional = false) {
	try {
		return await stat(path);
	} catch (error) {
		if (!optional || !isMissing(error)) warn(diagnostics, path, error);
		return undefined;
	}
}

export async function readOptionalText(path: string, diagnostics: ResourceDiagnostic[]): Promise<string | undefined> {
	try {
		return stripBom(await readFile(path, "utf8"));
	} catch (error) {
		if (!isMissing(error)) warn(diagnostics, path, error);
		return undefined;
	}
}

export async function directoryEntries(path: string, diagnostics: ResourceDiagnostic[]) {
	try {
		const entries = await readdir(path, { withFileTypes: true });
		return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	} catch (error) {
		warn(diagnostics, path, error);
		return [];
	}
}

type NamedResource = { name: string; filePath: string; sourceInfo: SourceInfo };

export interface DiscoverySnapshot<T> {
	items: ReadonlyMap<string, T>;
	seen: ReadonlySet<string>;
	warnings: readonly ResourceDiagnostic[];
	collisions: readonly ResourceDiagnostic[];
}

export async function discoverResources<T extends NamedResource>(
	kind: "skill" | "prompt",
	paths: ResourcePath[],
	loadDirectory: (path: string, diagnostics: ResourceDiagnostic[]) => Promise<string[]>,
	loadFile: (path: string, source: SourceInfo, diagnostics: ResourceDiagnostic[]) => Promise<T | undefined>,
	previous?: DiscoverySnapshot<T>,
) {
	const items = new Map(previous?.items);
	const seen = new Set(previous?.seen);
	const diagnostics = [...(previous?.warnings ?? [])];
	const collisions = [...(previous?.collisions ?? [])];
	for (const root of paths) {
		let rootPath: string;
		let metadata: PathMetadata;
		try {
			if (!root.path) throw new Error("Resource path is empty");
			rootPath = resolveResourcePath(root.path, root.relativeTo, root.homeDir);
			metadata = root.metadata.baseDir
				? { ...root.metadata, baseDir: resolveResourcePath(root.metadata.baseDir, root.relativeTo, root.homeDir) }
				: root.metadata;
		} catch (error) {
			warn(diagnostics, root.path, error);
			continue;
		}
		const stat = await entryKind(rootPath, diagnostics, root.optional);
		if (!stat) continue;
		const base = stat.isDirectory() ? rootPath : dirname(rootPath);
		let files: string[];
		if (stat.isDirectory()) {
			files = await loadDirectory(rootPath, diagnostics);
		} else if (!root.optional && stat.isFile() && rootPath.endsWith(".md")) {
			files = [rootPath];
		} else {
			warn(
				diagnostics,
				rootPath,
				root.optional ? "Expected a resource directory" : "Expected a Markdown file or directory",
			);
			continue;
		}
		for (const path of files) {
			let key: string;
			try {
				key = pathKey(await realpath(path));
			} catch (error) {
				warn(diagnostics, path, error);
				continue;
			}
			if (seen.has(key)) continue;

			const item = await loadFile(path, sourceInfo(path, base, metadata), diagnostics);
			if (!item) continue;
			seen.add(key);
			const winner = items.get(item.name);
			if (winner === undefined) {
				items.set(item.name, item);
			} else {
				collisions.push({
					type: "collision",
					path,
					message: `name "${kind === "prompt" ? "/" : ""}${item.name}" collision`,
					collision: {
						resourceType: kind,
						name: item.name,
						winnerPath: winner.filePath,
						loserPath: path,
						winnerSource: winner.sourceInfo.source,
						loserSource: item.sourceInfo.source,
					},
				});
			}
		}
	}
	return {
		items: [...items.values()],
		diagnostics: [...diagnostics, ...collisions],
		snapshot: { items, seen, warnings: diagnostics, collisions },
	};
}
