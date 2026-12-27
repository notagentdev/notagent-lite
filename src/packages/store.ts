import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { acquireLock } from "../config/index.ts";
import { renameWithRetry, writeFileAtomic } from "../fs/index.ts";
import { execFileCaptured } from "../process/index.ts";
import { fileStat, isMissing, isRecord, readManifest, readText } from "./files.ts";
import { isNpmRange, legacyGitIdentity, type PackageSourceSpec, parsePackageSource } from "./source.ts";
import { newestVersion } from "./versions.ts";

type ManagedSource = Exclude<PackageSourceSpec, { kind: "local" }>;
export type InstalledPackage = { path: string; revision?: string };

const versionPointer = "current";
const metadataName = ".notagent-lite-package.json";
const digest = (key: string) => createHash("sha256").update(key).digest("hex");
const exists = async (path: string) => (await fileStat(path)) !== undefined;

// Windows subprocesses such as cmd.exe still impose limits on their working directory.
const packageKeyLength = process.platform === "win32" ? 32 : 64;

function identityDirectory(root: string, source: PackageSourceSpec, length = packageKeyLength): string {
	return join(root, digest(source.identity).slice(0, length));
}

function selectorKey(source: ManagedSource): string {
	const selector = source.kind === "git" ? (source.ref ?? "") : source.kind === "npm" ? source.selector : "";
	return digest(selector);
}

function installDirectory(root: string, source: ManagedSource, length = packageKeyLength): string {
	return join(identityDirectory(root, source, length), selectorKey(source).slice(0, length));
}

function legacyGitDirectory(root: string, source: Extract<ManagedSource, { kind: "git" }>): string | undefined {
	const identity = legacyGitIdentity(source.url);
	return identity === undefined ? undefined : join(root, digest(identity));
}

export async function withPackageLock<T>(root: string, action: () => Promise<T>): Promise<T> {
	await mkdir(root, { recursive: true, mode: 0o700 });
	const key = join(await realpath(root), ".packages");
	const release = await acquireLock(key, { retries: 600, minTimeout: 250, maxTimeout: 500 });
	try {
		for (const entry of await readdir(root)) {
			if (/^\.remove-[A-Za-z0-9]+$/.test(entry)) await rm(join(root, entry), { recursive: true, force: true });
		}
		return await action();
	} finally {
		await release();
	}
}

async function command(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
	const result = await execFileCaptured(file, args, {
		cwd,
		env,
		maxBytes: 128 * 1024,
		timeoutMs: 120_000,
		afterDrain: "terminate",
	});
	const { outcome } = result;
	if (outcome.kind === "exited" && outcome.code === 0 && outcome.drained) return result.stdout.trim();
	const reason =
		outcome.kind === "spawn-error"
			? outcome.error.message
			: outcome.kind === "exited"
				? `exit ${outcome.code}${outcome.drained ? "" : " with child pipes still open"}`
				: outcome.kind === "signaled"
					? outcome.signal
					: outcome.kind;
	const output = result.stderr.trim() || result.stdout.trim();
	throw new Error(
		`${file} failed (${reason})${output ? `\n${output}` : ""}${result.truncated ? "\n[output truncated]" : ""}`,
	);
}

/** How npm runs for a package: with its lifecycle scripts or not, and by which command. */
export interface NpmOptions {
	scripts: boolean;
	command?: readonly string[];
}

async function npmExecutable(configured: readonly string[] = []): Promise<[string, ...string[]]> {
	const [file, ...prefix] = configured;
	if (file) return [file, ...prefix];
	if (process.platform !== "win32") return ["npm"];
	// Windows npm.cmd requires a shell. Resolve the JS entrypoint of the matching PATH installation.
	const paths = Object.entries(process.env).find(([key]) => key.toLowerCase() === "path")?.[1];
	for (const folder of paths?.split(delimiter) ?? []) {
		if (!folder) continue;
		const directory = resolve(folder.replace(/^"|"$/g, ""));
		const executable = join(directory, "npm.exe");
		if ((await fileStat(executable))?.isFile()) return [executable];
		const entry = join(directory, "node_modules", "npm", "bin", "npm-cli.js");
		if ((await fileStat(entry))?.isFile()) return [process.execPath, entry];
	}
	throw new Error("Could not find npm-cli.js next to a Windows PATH entry");
}

async function npm(cwd: string, args: string[], options: NpmOptions): Promise<string> {
	const [file, ...prefix] = await npmExecutable(options.command);
	return command(file, [...prefix, ...args], cwd);
}

async function npmInstall(cwd: string, options: NpmOptions, spec?: string): Promise<void> {
	const args = [
		"install",
		"--prefix",
		cwd,
		"--global=false",
		"--omit=dev",
		"--legacy-peer-deps",
		"--no-audit",
		"--no-fund",
		"--install-links",
		"--prefer-online",
		spec === undefined ? "--no-save" : "--save",
		`--ignore-scripts=${!options.scripts}`,
	];
	if (spec !== undefined) args.push("--", spec);
	await npm(cwd, args, options);
}

const gitLocalVariables = new Set([
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_COMMON_DIR",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_NAMESPACE",
	"GIT_QUARANTINE_PATH",
	"GIT_SHALLOW_FILE",
]);

function git(args: string[], cwd: string, stage: string, allowFile: boolean) {
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !gitLocalVariables.has(key.toUpperCase())),
	);
	const config = process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];
	return command("git", [...config, "-c", `core.hooksPath=${join(stage, ".git-hooks-disabled")}`, ...args], cwd, {
		...env,
		GIT_TERMINAL_PROMPT: "0",
		GCM_INTERACTIVE: "never",
		GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
		GIT_ALLOW_PROTOCOL: allowFile ? "file" : "https:http:ssh:git",
	});
}

async function npmInstallSpec(
	stage: string,
	source: Exclude<ManagedSource, { kind: "git" }>,
	options: NpmOptions,
): Promise<string> {
	if (source.kind === "tarball" || !isNpmRange(source.selector)) return source.spec;
	// npm install can prefer the latest dist-tag even when a higher version satisfies a range.
	const lookup = source.selector === "*" ? `${source.name}@>=0.0.0` : source.spec;
	const versions: unknown = JSON.parse(await npm(stage, ["view", "--json", "--", lookup, "version"], options));
	return `${source.name}@${newestVersion(versions)}`;
}

function installedNpmPath(root: string, name: string): string {
	const parsed = parsePackageSource(`npm:${name}`, root);
	if (parsed.kind !== "npm" || name !== parsed.name) throw new Error(`Invalid installed npm package name: ${name}`);
	return join(root, "node_modules", ...name.split("/"));
}

async function atInstallDirectory(dir: string, source: ManagedSource): Promise<InstalledPackage | undefined> {
	const metadata = await readManifest(join(dir, metadataName));
	if (!metadata) return undefined;
	let path: string;
	if (source.kind === "git") {
		path = join(dir, "repo");
	} else {
		const name = source.kind === "npm" ? source.name : metadata.name;
		if (typeof name !== "string") throw new Error(`Missing npm package name in ${dir}`);
		path = installedNpmPath(dir, name);
	}
	if (!(await fileStat(path))?.isDirectory()) return undefined;
	return { path, revision: typeof metadata.revision === "string" ? metadata.revision : undefined };
}

async function verifiedLegacyGit(dir: string, source: Extract<ManagedSource, { kind: "git" }>) {
	const installed = await atInstallDirectory(dir, source);
	if (!installed) return undefined;
	const config = join(installed.path, ".git", "config");
	if (!(await fileStat(config))?.isFile()) return undefined;
	const result = await execFileCaptured(
		"git",
		["config", "--no-includes", "--file", config, "--get-all", "remote.origin.url"],
		{
			cwd: dir,
			maxBytes: 4096,
			timeoutMs: 5000,
			afterDrain: "terminate",
		},
	);
	if (result.outcome.kind === "exited" && result.outcome.code === 1 && result.outcome.drained) return undefined;
	if (result.outcome.kind !== "exited" || result.outcome.code !== 0 || !result.outcome.drained || result.truncated)
		throw new Error(`Could not verify Git origin for legacy package at ${dir}`);
	try {
		const origin = parsePackageSource(result.stdout.trim(), dir);
		return origin.kind === "git" && origin.identity === source.identity ? installed : undefined;
	} catch (error) {
		throw new Error(`Invalid Git origin for legacy package at ${dir}`, { cause: error });
	}
}

async function readInstallation(directory: string, source: ManagedSource): Promise<InstalledPackage | undefined> {
	const version = await readText(join(directory, versionPointer));
	if (version === undefined) return atInstallDirectory(directory, source);
	if (!/^\.version-[A-Za-z0-9]+$/.test(version)) throw new Error(`Invalid package version pointer at ${directory}`);
	const installed = await atInstallDirectory(join(directory, version), source);
	if (!installed) throw new Error(`Incomplete published package at ${directory}`);
	return installed;
}

export async function installedPackage(root: string, source: PackageSourceSpec): Promise<InstalledPackage | undefined> {
	if (source.kind !== "local") {
		const installed = await readInstallation(installDirectory(root, source), source);
		if (installed) return installed;
		if (packageKeyLength !== 64) {
			const previous = await readInstallation(installDirectory(root, source, 64), source);
			if (previous) return previous;
		}
		const legacy = source.kind === "git" ? legacyGitDirectory(root, source) : undefined;
		return legacy && source.kind === "git" ? verifiedLegacyGit(join(legacy, selectorKey(source)), source) : undefined;
	}
	const info = await fileStat(source.path);
	return info?.isDirectory() || info?.isFile() ? { path: source.path } : undefined;
}

async function prepareGit(
	stage: string,
	source: Extract<ManagedSource, { kind: "git" }>,
	npmOptions: NpmOptions,
	before: InstalledPackage | undefined,
): Promise<string> {
	const path = join(stage, "repo");
	const local = source.url.startsWith("file:");
	const clone = ["clone", "--no-checkout", "--no-recurse-submodules"];
	const previous = before && (await fileStat(join(before.path, ".git")))?.isDirectory() ? before.path : undefined;
	if (previous) {
		await git([...clone, "--no-hardlinks", "--", previous, path], stage, stage, true);
		await git(["remote", "set-url", "origin", source.url], path, stage, local);
	} else {
		await git([...clone, "--", source.url, path], stage, stage, local);
	}
	const fetchRef = source.ref ?? (previous ? "HEAD" : undefined);
	let target = fetchRef ? "FETCH_HEAD" : "HEAD";
	if (fetchRef) {
		try {
			await git(["fetch", "--no-tags", "--no-recurse-submodules", "--", "origin", fetchRef], path, stage, local);
		} catch (error) {
			// A server does not resolve an abbreviated commit, but a clone with all its commits does.
			if (!/^[\da-f]{4,63}$/i.test(fetchRef)) throw error;
			target = await git(["rev-parse", "--verify", "--quiet", `${fetchRef}^{commit}`], path, stage, local).catch(() => {
				throw error;
			});
		}
	}
	await git(["reset", "--hard", target], path, stage, local);
	const revision = await git(["rev-parse", "HEAD"], path, stage, local);
	if (!/^(?:[\da-f]{40}|[\da-f]{64})$/.test(revision)) throw new Error("Git did not return a commit ID");
	const manifest = await readManifest(join(path, "package.json"));
	if (
		manifest &&
		(npmOptions.scripts ||
			["dependencies", "optionalDependencies"].some((key) => {
				const value = manifest[key];
				return isRecord(value) && Object.keys(value).length > 0;
			}))
	) {
		await npmInstall(path, npmOptions);
	}
	return revision;
}

async function prepare(
	stage: string,
	source: ManagedSource,
	npmOptions: NpmOptions,
	before?: InstalledPackage,
): Promise<void> {
	let name: string | undefined;
	let revision: string | undefined;
	if (source.kind === "git") {
		revision = await prepareGit(stage, source, npmOptions, before);
	} else {
		// An explicit project boundary keeps npm from using an ancestor workspace or lockfile.
		await writeFile(join(stage, "package.json"), '{"private":true}\n');
		await npmInstall(stage, npmOptions, await npmInstallSpec(stage, source, npmOptions));
		if (source.kind === "npm") {
			name = source.name;
		} else {
			const deps = (await readManifest(join(stage, "package.json")))?.dependencies;
			const keys = isRecord(deps) ? Object.keys(deps) : [];
			if (keys.length !== 1) throw new Error("Expected one npm package from the tarball");
			name = keys[0];
		}
		if (!name) throw new Error("npm did not install the requested package");
		const manifest = await readManifest(join(installedNpmPath(stage, name), "package.json"));
		if (!manifest || typeof manifest.version !== "string") throw new Error("Installed npm package has no version");
		revision = manifest.version;
	}
	await writeFile(join(stage, metadataName), JSON.stringify({ name, revision }));
}

async function removeEmptyDirectory(path: string) {
	try {
		await rmdir(path);
	} catch (error) {
		if (!isMissing(error) && !(error instanceof Error && "code" in error && error.code === "ENOTEMPTY")) throw error;
	}
}

export async function stagePackage(
	root: string,
	source: ManagedSource,
	npmOptions: NpmOptions,
	persist: () => Promise<void>,
	before?: InstalledPackage,
): Promise<InstalledPackage> {
	const destination = installDirectory(root, source);
	await mkdir(destination, { recursive: true, mode: 0o700 });
	const stage = await mkdtemp(join(destination, ".version-"));
	const pointer = join(destination, versionPointer);
	let published = false;
	try {
		await prepare(stage, source, npmOptions, before);
		const installed = await atInstallDirectory(stage, source);
		if (!installed) throw new Error("Package installation did not produce a resource directory");
		const previous = await readText(pointer);
		await writeFileAtomic(pointer, basename(stage), { mode: 0o600 });
		published = true;
		try {
			await persist();
		} catch (error) {
			if (previous === undefined) await rm(pointer);
			else await writeFileAtomic(pointer, previous, { mode: 0o600 });
			published = false;
			throw error;
		}
		// Resolvers may already hold the previous path. Keep all published versions until removal.
		return installed;
	} finally {
		if (!published) {
			await rm(stage, { recursive: true, force: true });
			await removeEmptyDirectory(destination);
			await removeEmptyDirectory(dirname(destination));
		}
	}
}

async function discardPackageDirectory(root: string, directory: string): Promise<void> {
	if (!(await exists(directory))) return;
	const trash = await mkdtemp(join(root, ".remove-"));
	try {
		await renameWithRetry(directory, join(trash, "package"));
	} finally {
		await rm(trash, { recursive: true, force: true });
	}
}

async function legacyGitInstallations(root: string, source: Extract<ManagedSource, { kind: "git" }>) {
	const legacy = legacyGitDirectory(root, source);
	if (!legacy || !(await exists(legacy))) return undefined;
	const matches: string[] = [];
	for (const entry of await readdir(legacy)) {
		if (!/^[a-f0-9]{64}$/.test(entry)) continue;
		const directory = join(legacy, entry);
		if (await verifiedLegacyGit(directory, source)) matches.push(directory);
	}
	return { parent: legacy, matches };
}

export async function deletePackage(
	root: string,
	source: PackageSourceSpec,
	persist: () => Promise<void>,
): Promise<void> {
	const legacy = source.kind === "git" ? await legacyGitInstallations(root, source) : undefined;
	// Once settings commit, an interruption can leave only an unconfigured installation.
	await persist();
	if (source.kind === "local") return;
	await discardPackageDirectory(root, identityDirectory(root, source));
	if (packageKeyLength !== 64) await discardPackageDirectory(root, identityDirectory(root, source, 64));
	if (legacy) {
		for (const directory of legacy.matches) await discardPackageDirectory(root, directory);
		await removeEmptyDirectory(legacy.parent);
	}
}
