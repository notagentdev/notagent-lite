import type { Stats } from "node:fs";
import { glob, readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ignore from "ignore";
import { CONFIG_DIR_NAME, expandHome, getPiAgentDir } from "../config/index.ts";
import { errorMessage, isRecord } from "./helpers.ts";
import type { SourceInfo } from "./types.ts";

export interface ExtensionLocation {
	path: string;
	baseDir?: string;
	requiresTrust?: boolean;
	sourceInfo?: SourceInfo;
}

export interface ExtensionDiscoveryOptions {
	cwd: string;
	agentDir: string;
	piAgentDir?: string;
	cliPaths?: readonly string[];
	settingsPaths?: readonly (string | ExtensionLocation)[];
	projectDirectories?: readonly string[];
	globalDirectories?: readonly string[];
	piProjectDirectories?: readonly string[];
	piGlobalDirectories?: readonly string[];
	noExtensions?: boolean;
}

export interface DiscoveredExtension {
	path: string;
	resolvedPath: string;
	sourceInfo: SourceInfo;
}

export interface ExtensionDiscoveryResult {
	entries: DiscoveredExtension[];
	errors: { path: string; error: string }[];
}

type DiscoveryIssue = { path: string; error: string };
type ScanResult = { paths: string[]; errors: DiscoveryIssue[] };

type Candidate = Required<Pick<ExtensionLocation, "path" | "requiresTrust">> & {
	builtin?: boolean;
	error?: string;
	sourceInfo: SourceInfo;
};

function locationPath(path: string, base: string): string {
	const expanded = expandHome(path);
	return resolve(base, expanded.startsWith("file://") ? fileURLToPath(expanded) : expanded);
}

function missing(error: unknown): boolean {
	return isRecord(error) && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

const extensions = new Set([".js", ".ts", ".mjs", ".cjs", ".mts", ".cts"]);
const autoExtensions = new Set([".js", ".ts"]);
export function extensionPathKey(path: string): string {
	return process.platform === "win32" ? path.toLowerCase() : path;
}

const lexical = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function createExtensionDiscoveryPass() {
	const stats = new Map<string, Promise<Stats | undefined>>();
	const manifests = new Map<string, Promise<string[] | undefined>>();
	const walks = new Map<string, Promise<ScanResult>>();
	const realPaths = new Map<string, Promise<string>>();

	function getStat(path: string) {
		const cached = stats.get(path);
		if (cached) return cached;
		const pending = stat(path).catch((error: unknown) => {
			if (!missing(error)) throw error;
			return undefined;
		});
		stats.set(path, pending);
		return pending;
	}

	async function optionalText(path: string) {
		try {
			return await readFile(path, "utf8");
		} catch (error) {
			if (!missing(error)) throw error;
			return undefined;
		}
	}

	async function readManifest(directory: string): Promise<string[] | undefined> {
		const content = await optionalText(join(directory, "package.json"));
		if (content === undefined) return;
		const manifest: unknown = JSON.parse(content);
		if (!isRecord(manifest) || !isRecord(manifest.pi) || manifest.pi.extensions === undefined) return;
		const paths = manifest.pi.extensions;
		if (!Array.isArray(paths) || paths.some((path) => typeof path !== "string")) {
			throw new Error("package.json pi.extensions must be an array of paths");
		}
		return paths;
	}

	async function entrypoints(directory: string, ancestors: readonly string[]): Promise<ScanResult | undefined> {
		const pending = manifests.get(directory) ?? readManifest(directory);
		manifests.set(directory, pending);
		const manifest = await pending;
		if (manifest !== undefined) {
			const result: ScanResult = { paths: [], errors: [] };
			for (const pattern of manifest) {
				const paths: string[] = [];
				try {
					if (/[*?[\]{}]/.test(pattern)) {
						for await (const match of glob(pattern, { cwd: directory, exclude: ["**/node_modules/**"] })) {
							paths.push(resolve(directory, match));
						}
						paths.sort(lexical);
					} else {
						paths.push(resolve(directory, pattern));
					}
					for (const path of paths) append(result, await probeEntry(path, false, ancestors));
				} catch (error) {
					result.errors.push({ path: directory, error: errorMessage(error) });
				}
			}
			return result;
		}
		for (const name of ["index.ts", "index.js"]) {
			const path = join(directory, name);
			if ((await getStat(path))?.isFile()) return { paths: [path], errors: [] };
		}
	}

	function append(result: ScanResult, next: ScanResult): void {
		result.paths.push(...next.paths);
		result.errors.push(...next.errors);
	}

	async function walk(directory: string, ancestors: readonly string[]): Promise<ScanResult> {
		const [names, ignoreText] = await Promise.all([readdir(directory), optionalText(join(directory, ".gitignore"))]);
		const ignored = ignore().add(ignoreText ?? "");
		const result: ScanResult = { paths: [], errors: [] };
		for (const name of names.sort(lexical)) {
			if (name.startsWith(".") || name === "node_modules" || ignored.ignores(name)) continue;
			const path = join(directory, name);
			try {
				const info = await getStat(path);
				if (info?.isDirectory() && !ignored.ignores(`${name}/`)) {
					append(result, await probeEntry(path, false, ancestors));
				} else if (info?.isFile() && autoExtensions.has(extname(name))) {
					result.paths.push(path);
				}
			} catch (error) {
				result.errors.push({ path, error: errorMessage(error) });
			}
		}
		return result;
	}

	function canonical(path: string) {
		const pending = realPaths.get(path) ?? realpath(path);
		realPaths.set(path, pending);
		return pending;
	}

	async function resolveEntry(path: string, scan: boolean, ancestors: readonly string[]): Promise<ScanResult> {
		const info = await getStat(path);
		if (info?.isFile()) return { paths: extensions.has(extname(path)) ? [path] : [], errors: [] };
		if (!info?.isDirectory()) return { paths: [], errors: [] };
		const key = await canonical(path);
		if (ancestors.includes(key)) throw new Error(`Circular extension manifest at ${path}`);
		const lineage = [...ancestors, key];
		const entries = await entrypoints(path, lineage);
		if (entries !== undefined) return entries;
		if (!scan) return { paths: [], errors: [] };
		const pending = walks.get(path) ?? walk(path, lineage);
		walks.set(path, pending);
		return pending;
	}

	async function probeEntry(path: string, scan: boolean, ancestors: readonly string[] = []): Promise<ScanResult> {
		try {
			return await resolveEntry(path, scan, ancestors);
		} catch (error) {
			return { paths: [], errors: [{ path, error: errorMessage(error) }] };
		}
	}

	return { probeEntry, canonical };
}

export function createExtensionDiscovery(options: ExtensionDiscoveryOptions, fs = createExtensionDiscoveryPass()) {
	const cwd = resolve(options.cwd);
	const agentDir = locationPath(options.agentDir, cwd);
	const piAgentDir = options.piAgentDir ? locationPath(options.piAgentDir, cwd) : getPiAgentDir();
	const candidates: Candidate[] = [];
	function add(location: ExtensionLocation, scope: SourceInfo["scope"], source: string) {
		const builtin = source === "cli" && location.path.startsWith("builtin:");
		let path = location.path;
		let error: string | undefined;
		try {
			if (!builtin) path = locationPath(path, location.baseDir ?? cwd);
		} catch (failure) {
			error = errorMessage(failure);
		}
		candidates.push({
			path,
			builtin,
			error,
			requiresTrust: location.requiresTrust ?? location.sourceInfo?.scope === "project",
			sourceInfo: location.sourceInfo ?? {
				path,
				source,
				scope,
				origin: "top-level",
				baseDir: builtin ? cwd : dirname(path),
			},
		});
	}
	function addDirectories(paths: readonly string[], scope: "project" | "user") {
		for (const path of paths) add({ path, requiresTrust: scope === "project" }, scope, "local");
	}

	for (const path of options.cliPaths ?? []) add({ path }, "temporary", "cli");
	if (!options.noExtensions) {
		const configured = (options.settingsPaths ?? []).map((location) =>
			typeof location === "string" ? { path: location } : location,
		);
		const topLevel = configured.filter(({ sourceInfo }) => sourceInfo?.origin !== "package");
		for (const location of topLevel.filter(({ sourceInfo }) => sourceInfo?.scope === "project")) {
			add(location, "project", "settings");
		}
		addDirectories(options.projectDirectories ?? [join(cwd, CONFIG_DIR_NAME, "extensions")], "project");
		addDirectories(options.piProjectDirectories ?? [join(cwd, ".pi", "extensions")], "project");
		for (const location of topLevel.filter(({ sourceInfo }) => sourceInfo?.scope !== "project")) {
			add(location, "user", "settings");
		}
		addDirectories(options.globalDirectories ?? [join(agentDir, "extensions")], "user");
		addDirectories(options.piGlobalDirectories ?? [join(piAgentDir, "extensions")], "user");
		for (const location of configured.filter(({ sourceInfo }) => sourceInfo?.origin === "package")) {
			add(location, location.sourceInfo?.scope === "project" ? "project" : "user", "settings");
		}
	}

	const scans = new Map<string, Promise<ScanResult>>();
	return {
		async discover(trusted: boolean): Promise<ExtensionDiscoveryResult> {
			const entries = [];
			const seen = new Set<string>();
			const errors = [];
			for (const candidate of candidates) {
				if (candidate.requiresTrust && !trusted) continue;
				if (candidate.error) {
					errors.push({ path: candidate.path, error: candidate.error });
					continue;
				}
				if (candidate.builtin) {
					if (!seen.has(candidate.path)) {
						seen.add(candidate.path);
						entries.push({ path: candidate.path, resolvedPath: candidate.path, sourceInfo: candidate.sourceInfo });
					}
					continue;
				}
				const pending = scans.get(candidate.path) ?? fs.probeEntry(candidate.path, true);
				scans.set(candidate.path, pending);
				const result = await pending;
				errors.push(...result.errors);
				if (
					!result.paths.length &&
					!result.errors.length &&
					["cli", "settings"].includes(candidate.sourceInfo.source)
				) {
					errors.push({ path: candidate.path, error: "No extension entry point found" });
				}
				for (const path of result.paths) {
					try {
						const resolvedPath = await fs.canonical(path);
						const key = extensionPathKey(resolvedPath);
						if (seen.has(key)) continue;
						seen.add(key);
						entries.push({ path, resolvedPath, sourceInfo: { ...candidate.sourceInfo, path } });
					} catch (error) {
						errors.push({ path, error: errorMessage(error) });
					}
				}
			}
			return { entries, errors };
		},
	};
}
