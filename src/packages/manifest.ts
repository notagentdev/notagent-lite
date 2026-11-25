import { glob, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path";
import ignore, { type Ignore } from "ignore";
import { Minimatch } from "minimatch";
import type { PackageSource, SourceInfo } from "../config/index.ts";
import { fileStat, isRecord, readManifest, readText } from "./files.ts";

export const resourceKinds = ["extensions", "skills", "prompts", "themes"] as const;
export type PackageResourceKind = (typeof resourceKinds)[number];
export type PackageFilter = Omit<Exclude<PackageSource, string>, "source">;
export type PackageScope = Extract<SourceInfo["scope"], "user" | "project">;

export interface PackageResource {
	kind: PackageResourceKind;
	path: string;
	sourceInfo: SourceInfo;
}

export interface ManifestOptions extends PackageFilter {
	source: string;
	scope: PackageScope;
}

type IgnoreRules = { root: string; matcher: Ignore };
const fileTypes = { extensions: /\.(?:ts|js)$/, skills: /\.md$/, prompts: /\.md$/, themes: /\.json$/ };
const portablePath = (path: string) => path.split(sep).join("/");
const visible = (name: string) => !name.startsWith(".") && name !== "node_modules";
const modifiers = (pattern: string) => /^[!+-]/.test(pattern);

function normalizedPattern(pattern: string): string {
	return posix.normalize(pattern.replace(/\\/g, "/")).replace(/\/$/, "");
}

function manifestPath(entry: string): string {
	const portable = entry.replace(/\\/g, "/");
	if (!portable || /^[/]|^[a-z]:/i.test(portable) || portable.split("/").includes("..") || portable.includes("\0")) {
		throw new Error(`Invalid pi manifest path: ${JSON.stringify(entry)}`);
	}
	return normalizedPattern(portable);
}

function stringList(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function readPackageFilter(value: unknown): PackageFilter {
	if (!isRecord(value)) throw new Error("Expected a package filter object");
	const filter: PackageFilter = {};
	if (value.autoload !== undefined) {
		if (typeof value.autoload !== "boolean") throw new Error("Package autoload must be a boolean");
		filter.autoload = value.autoload;
	}
	for (const kind of resourceKinds) {
		const patterns = value[kind];
		if (patterns === undefined) continue;
		if (!stringList(patterns)) throw new Error(`Package ${kind} must be an array of strings`);
		filter[kind] = patterns;
	}
	return filter;
}

export function selectResource(path: string, root: string, patterns: string[] | undefined, autoload: boolean) {
	if (!patterns?.length) return patterns === undefined && autoload;
	const matchingPaths = basename(path) === "SKILL.md" ? [path, dirname(path)] : [path];
	const exact = matchingPaths.flatMap((entry) => [portablePath(entry), portablePath(relative(root, entry))]);
	const globPaths = [...exact, ...matchingPaths.map((entry) => basename(entry))];
	const matches = (pattern: string, literal: boolean) => {
		const normalized = normalizedPattern(pattern);
		if (literal) return exact.includes(normalized);
		const matcher = new Minimatch(normalized, { nonegate: true, nocomment: true });
		return globPaths.some((entry) => matcher.match(entry));
	};
	if (!autoload) {
		let enabled: boolean | undefined;
		for (const pattern of patterns) {
			const modifier = pattern[0];
			if (modifiers(pattern) ? matches(pattern.slice(1), modifier !== "!") : matches(pattern, false)) {
				enabled = modifier !== "-" && modifier !== "!";
			}
		}
		return enabled;
	}
	const includes = patterns.filter((pattern) => !modifiers(pattern));
	const matchesModifier = (modifier: string) =>
		patterns.some((pattern) => pattern.startsWith(modifier) && matches(pattern.slice(1), modifier !== "!"));
	return (
		!matchesModifier("-") &&
		(matchesModifier("+") ||
			((!includes.length || includes.some((pattern) => matches(pattern, false))) && !matchesModifier("!")))
	);
}

async function ignoreRules(dir: string, inherited: IgnoreRules[]): Promise<IgnoreRules[]> {
	const files = await Promise.all([".gitignore", ".ignore", ".fdignore"].map((name) => readText(join(dir, name))));
	const patterns = files.filter((file) => file !== undefined);
	return patterns.length ? [...inherited, { root: dir, matcher: ignore().add(patterns) }] : inherited;
}

function isIgnored(path: string, directory: boolean, rules: IgnoreRules[]): boolean {
	let ignored = false;
	for (const { root, matcher } of rules) {
		const entry = portablePath(relative(root, path)) + (directory ? "/" : "");
		const result = matcher.test(entry);
		if (result.ignored || result.unignored) ignored = result.ignored;
	}
	return ignored;
}

async function* children(dir: string, rules: IgnoreRules[]) {
	const entries = await readdir(dir, { withFileTypes: true });
	for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
		if (!visible(entry.name)) continue;
		const path = join(dir, entry.name);
		const info = entry.isSymbolicLink() ? await fileStat(path) : entry;
		if (!info || isIgnored(path, info.isDirectory(), rules)) continue;
		yield { path, info };
	}
}

async function extensionEntrypoints(dir: string, ancestors: ReadonlySet<string>): Promise<string[]> {
	const manifest = await readManifest(join(dir, "package.json"));
	const pi = manifest?.pi;
	if (isRecord(pi) && pi.extensions !== undefined) {
		if (!stringList(pi.extensions)) throw new Error(`Invalid pi.extensions in ${dir}`);
		const paths = await manifestEntries(dir, "extensions", pi.extensions, ancestors);
		if (paths.length) return paths;
	}
	for (const name of ["index.ts", "index.js"]) {
		const path = join(dir, name);
		if ((await fileStat(path))?.isFile()) return [path];
	}
	return [];
}

async function collectDirectory(
	dir: string,
	kind: PackageResourceKind,
	ancestors: ReadonlySet<string>,
	inherited: IgnoreRules[] = [],
	top = true,
): Promise<string[]> {
	const canonical = await realpath(dir);
	if (ancestors.has(canonical)) return [];
	const lineage = new Set([...ancestors, canonical]);
	const rules = await ignoreRules(dir, inherited);
	if (kind === "extensions") {
		const entrypoints = await extensionEntrypoints(dir, lineage);
		if (entrypoints.length) return entrypoints;
	}
	if (kind === "skills") {
		const skill = join(dir, "SKILL.md");
		if (!isIgnored(skill, false, rules) && (await fileStat(skill))?.isFile()) return [skill];
	}
	const paths: string[] = [];
	for await (const { path, info } of children(dir, rules)) {
		if (info.isFile() && fileTypes[kind].test(path) && (kind !== "skills" || top)) paths.push(path);
		if (!info.isDirectory()) continue;
		if (kind === "extensions") {
			if (!lineage.has(await realpath(path))) paths.push(...(await extensionEntrypoints(path, lineage)));
		} else {
			paths.push(...(await collectDirectory(path, kind, lineage, rules, false)));
		}
	}
	return paths;
}

async function collectPath(path: string, kind: PackageResourceKind, ancestors: ReadonlySet<string>) {
	const info = await fileStat(path);
	if (info?.isFile()) return [path];
	return info?.isDirectory() ? collectDirectory(path, kind, ancestors) : [];
}

async function manifestEntries(
	root: string,
	kind: PackageResourceKind,
	entries: string[],
	ancestors: ReadonlySet<string>,
) {
	const paths: string[] = [];
	for (const entry of entries) {
		if (modifiers(entry)) continue;
		const pattern = manifestPath(entry);
		const matcher = new Minimatch(pattern);
		if (matcher.hasMagic()) {
			const expanded: string[] = [];
			for (const alternative of matcher.braceExpand()) manifestPath(alternative);
			for await (const match of glob(pattern, { cwd: root })) {
				if (match.split(sep).every((segment) => !segment.startsWith("."))) expanded.push(match);
			}
			for (const match of expanded.sort()) paths.push(...(await collectPath(join(root, match), kind, ancestors)));
		} else {
			paths.push(...(await collectPath(join(root, pattern), kind, ancestors)));
		}
	}
	const overrides = entries.filter(modifiers);
	return [...new Set(paths)].filter((path) => !overrides.length || selectResource(path, root, overrides, true));
}

/** Discover only resources declared by pi or found in its conventional directories. */
export async function discoverPackageResources(
	path: string,
	localExtension = false,
): Promise<{ root: string; resources: Map<PackageResourceKind, string[]>; changelogPath?: string }> {
	const dir = resolve(path);
	const info = await fileStat(dir);
	if (!info?.isDirectory() && !info?.isFile()) throw new Error(`Package path is missing: ${dir}`);
	const resources = new Map<PackageResourceKind, string[]>();
	if (info.isFile()) {
		resources.set("extensions", [dir]);
		return { root: dirname(dir), resources };
	}
	const piValue = (await readManifest(join(dir, "package.json")))?.pi;
	const pi = isRecord(piValue) ? piValue : {};
	const explicit = resourceKinds.some((kind) => pi[kind] !== undefined);
	for (const kind of resourceKinds) {
		const entries = pi[kind];
		if (entries !== undefined && !stringList(entries)) throw new Error(`Invalid pi.${kind} in ${dir}`);
		const paths = explicit
			? await manifestEntries(dir, kind, entries ?? [], new Set())
			: await collectPath(join(dir, kind), kind, new Set());
		resources.set(kind, paths);
	}
	if (localExtension && !explicit) {
		const conventions = await Promise.all(resourceKinds.map((kind) => fileStat(join(dir, kind))));
		if (conventions.every((entry) => entry === undefined)) {
			resources.set("extensions", await collectDirectory(dir, "extensions", new Set()));
		}
	}
	const changelog = pi.changelogPath ?? "CHANGELOG.md";
	const candidate = typeof changelog === "string" && changelog ? join(dir, manifestPath(changelog)) : undefined;
	const changelogPath = candidate && (await fileStat(candidate))?.isFile() ? candidate : undefined;
	return { root: dir, resources, changelogPath };
}

export function filteredResources(
	discovery: Awaited<ReturnType<typeof discoverPackageResources>>,
	options: ManifestOptions,
	delta?: ManifestOptions,
): PackageResource[] {
	const { root, resources, changelogPath } = discovery;
	const result: PackageResource[] = [];
	for (const [kind, paths] of resources) {
		for (const path of paths) {
			const override = delta?.[kind] === undefined ? undefined : selectResource(path, root, delta[kind], false);
			const enabled = override ?? selectResource(path, root, options[kind], options.autoload !== false);
			if (!enabled) continue;
			const { source, scope } = override === undefined ? options : (delta ?? options);
			result.push({ kind, path, sourceInfo: { path, source, scope, origin: "package", baseDir: root, changelogPath } });
		}
	}
	return result;
}

export async function resolvePackageManifest(path: string, options: ManifestOptions): Promise<PackageResource[]> {
	return filteredResources(await discoverPackageResources(path), options);
}
