import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { SourceInfo } from "../config/index.ts";
import { expandHome, getPiCompatibilityPaths, getProjectPaths } from "../config/index.ts";
import { stripBom } from "./frontmatter.ts";
import type { PathMetadata, ResourceDiagnostic } from "./types.ts";

export type ResourceDirectory = "skills" | "prompts";

export const SYSTEM_PROMPT_FILES = { system: "SYSTEM.md", append: "APPEND_SYSTEM.md" } as const;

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
	skillLayout?: "agents";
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

function agentsSkillsDir(dir: string): string {
	return join(dir, ".agents", "skills");
}

async function resolvedPathKey(path: string, diagnostics?: ResourceDiagnostic[]): Promise<string | undefined> {
	try {
		return pathKey(await realpath(path));
	} catch (error) {
		if (isMissing(error)) return;
		if (!diagnostics) throw error;
		warn(diagnostics, path, error);
	}
}

export async function projectAgentsSkillPaths(
	cwd: string,
	homeDir: string,
	diagnostics?: ResourceDiagnostic[],
): Promise<string[]> {
	const userPath = agentsSkillsDir(homeDir);
	const candidates: string[] = [];
	for (let dir = cwd; ; dir = dirname(dir)) {
		const path = agentsSkillsDir(dir);
		if (pathKey(path) !== pathKey(userPath)) candidates.push(path);
		if (dirname(dir) === dir) break;
	}
	const [userKey, paths] = await Promise.all([
		resolvedPathKey(userPath, diagnostics),
		Promise.all(candidates.map(async (path) => ({ path, key: await resolvedPathKey(path, diagnostics) }))),
	]);
	return paths.filter(({ key }) => key !== undefined && key !== userKey).map(({ path }) => path);
}

export function conventionalPaths(
	options: DiscoveryOptions,
	directory: ResourceDirectory,
	projectAgentsSkills: readonly ResourcePath[] = [],
): ResourcePath[] {
	const { homeDir = homedir(), projectTrusted = false } = options;
	const cwd = resolveResourcePath(options.cwd, undefined, homeDir);
	const agentDir = resolveResourcePath(options.agentDir, undefined, homeDir);
	const [piUser, piProject] = getPiCompatibilityPaths({ cwd, homedir: homeDir });
	// Every project directory comes before every user directory, so a project resource wins a name collision.
	return [
		...(projectTrusted
			? [
					localDirectory(getProjectPaths(cwd)[directory], "project", "local"),
					localDirectory(piProject[directory], "project", "pi"),
					...projectAgentsSkills,
				]
			: []),
		localDirectory(join(agentDir, directory), "user", "local"),
		localDirectory(piUser[directory], "user", "pi"),
	];
}

export async function conventionalSkillPaths(
	options: DiscoveryOptions,
	diagnostics: ResourceDiagnostic[],
): Promise<ResourcePath[]> {
	const homeDir = resolveResourcePath(options.homeDir ?? homedir());
	const cwd = resolveResourcePath(options.cwd, undefined, homeDir);
	const project = options.projectTrusted ? await projectAgentsSkillPaths(cwd, homeDir, diagnostics) : [];
	const agentsDirectory = (path: string, scope: "user" | "project"): ResourcePath => {
		const entry = localDirectory(path, scope, "local");
		return { ...entry, skillLayout: "agents", metadata: { ...entry.metadata, baseDir: dirname(path) } };
	};
	return [
		...conventionalPaths(
			options,
			"skills",
			project.map((path) => agentsDirectory(path, "project")),
		),
		agentsDirectory(agentsSkillsDir(homeDir), "user"),
	];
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
	loadDirectory: (
		path: string,
		diagnostics: ResourceDiagnostic[],
		layout: ResourcePath["skillLayout"],
	) => Promise<string[]>,
	loadFile: (path: string, source: SourceInfo, diagnostics: ResourceDiagnostic[]) => Promise<T | undefined>,
	previous?: DiscoverySnapshot<T>,
	initialWarnings: readonly ResourceDiagnostic[] = [],
) {
	const items = new Map(previous?.items);
	const seen = new Set(previous?.seen);
	const diagnostics = [...(previous?.warnings ?? []), ...initialWarnings];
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
			files = await loadDirectory(rootPath, diagnostics, root.skillLayout);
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
