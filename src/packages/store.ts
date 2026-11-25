import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import lockfile from "proper-lockfile";
import { execFileCaptured } from "../process/index.ts";
import { fileStat, isMissing, isRecord, readManifest } from "./files.ts";
import { isNpmRange, type PackageSourceSpec, parsePackageSource } from "./source.ts";
import { newestVersion } from "./versions.ts";

type ManagedSource = Exclude<PackageSourceSpec, { kind: "local" }>;
export type InstalledPackage = { path: string; revision?: string };

const metadataName = ".bpi-package.json";
const digest = (key: string) => createHash("sha256").update(key).digest("hex");
const exists = async (path: string) => (await fileStat(path)) !== undefined;

function identityDirectory(root: string, source: PackageSourceSpec): string {
	return join(root, digest(source.identity));
}

function installDirectory(root: string, source: ManagedSource): string {
	const selector = source.kind === "git" ? (source.ref ?? "") : source.kind === "npm" ? source.selector : "";
	return join(identityDirectory(root, source), digest(selector));
}

export async function withPackageLock<T>(root: string, action: () => Promise<T>): Promise<T> {
	await mkdir(root, { recursive: true, mode: 0o700 });
	const key = join(await realpath(root), ".packages");
	const release = await lockfile.lock(key, {
		realpath: false,
		stale: 30_000,
		retries: { retries: 600, minTimeout: 250, maxTimeout: 500 },
	});
	try {
		return await action();
	} finally {
		await release();
	}
}

function errorMessage(error: unknown) {
	return error instanceof Error ? error.message : String(error);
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

async function npmExecutable(): Promise<[string, ...string[]]> {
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

async function npm(cwd: string, args: string[]): Promise<string> {
	const [file, ...prefix] = await npmExecutable();
	return command(file, [...prefix, ...args], cwd);
}

async function npmInstall(cwd: string, scripts: boolean, spec?: string): Promise<void> {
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
		`--ignore-scripts=${!scripts}`,
	];
	if (spec !== undefined) args.push("--", spec);
	await npm(cwd, args);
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
	return command("git", ["-c", `core.hooksPath=${join(stage, ".git-hooks-disabled")}`, ...args], cwd, {
		...env,
		GIT_TERMINAL_PROMPT: "0",
		GCM_INTERACTIVE: "never",
		GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
		GIT_ALLOW_PROTOCOL: allowFile ? "file" : "https:http:ssh:git",
	});
}

async function npmInstallSpec(stage: string, source: Exclude<ManagedSource, { kind: "git" }>): Promise<string> {
	if (source.kind === "tarball" || !isNpmRange(source.selector)) return source.spec;
	// npm install can prefer the latest dist-tag even when a higher version satisfies a range.
	const lookup = source.selector === "*" ? `${source.name}@>=0.0.0` : source.spec;
	const versions: unknown = JSON.parse(await npm(stage, ["view", "--json", "--", lookup, "version"]));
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

export async function installedPackage(root: string, source: PackageSourceSpec): Promise<InstalledPackage | undefined> {
	if (source.kind !== "local") return atInstallDirectory(installDirectory(root, source), source);
	const info = await fileStat(source.path);
	return info?.isDirectory() || info?.isFile() ? { path: source.path } : undefined;
}

async function prepareGit(
	stage: string,
	source: Extract<ManagedSource, { kind: "git" }>,
	scripts: boolean,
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
	if (fetchRef) {
		await git(["fetch", "--no-tags", "--no-recurse-submodules", "--", "origin", fetchRef], path, stage, local);
	}
	await git(["reset", "--hard", fetchRef ? "FETCH_HEAD" : "HEAD"], path, stage, local);
	const revision = await git(["rev-parse", "HEAD"], path, stage, local);
	if (!/^(?:[\da-f]{40}|[\da-f]{64})$/.test(revision)) throw new Error("Git did not return a commit ID");
	const manifest = await readManifest(join(path, "package.json"));
	if (
		manifest &&
		(scripts ||
			["dependencies", "optionalDependencies"].some((key) => {
				const value = manifest[key];
				return isRecord(value) && Object.keys(value).length > 0;
			}))
	) {
		await npmInstall(path, scripts);
	}
	return revision;
}

async function prepare(
	stage: string,
	source: ManagedSource,
	scripts: boolean,
	before?: InstalledPackage,
): Promise<void> {
	let name: string | undefined;
	let revision: string | undefined;
	if (source.kind === "git") {
		revision = await prepareGit(stage, source, scripts, before);
	} else {
		// An explicit project boundary keeps npm from using an ancestor workspace or lockfile.
		await writeFile(join(stage, "package.json"), '{"private":true}\n');
		await npmInstall(stage, scripts, await npmInstallSpec(stage, source));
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

async function rollback(previous: string, original: string, cause: unknown): Promise<never> {
	try {
		await rename(previous, original);
	} catch (error) {
		throw new AggregateError([cause, error], `${errorMessage(cause)}; restore the package from ${previous}`);
	}
	throw cause;
}

export async function stagePackage(
	root: string,
	source: ManagedSource,
	scripts: boolean,
	persist: () => Promise<void>,
	before?: InstalledPackage,
): Promise<InstalledPackage> {
	const destination = installDirectory(root, source);
	const parent = dirname(destination);
	await mkdir(parent, { recursive: true, mode: 0o700 });
	const stage = await mkdtemp(join(parent, ".install-"));
	const previous = `${stage}-previous`;
	try {
		await prepare(stage, source, scripts, before);
		const installed = await atInstallDirectory(stage, source);
		if (!installed) throw new Error("Package installation did not produce a resource directory");
		if (await exists(destination)) await rename(destination, previous);
		try {
			await rename(stage, destination);
		} catch (error) {
			if (await exists(previous)) await rollback(previous, destination, error);
			throw error;
		}
		try {
			await persist();
		} catch (error) {
			await rm(destination, { recursive: true, force: true });
			if (await exists(previous)) await rollback(previous, destination, error);
			throw error;
		}
		await rm(previous, { recursive: true, force: true });
		return { ...installed, path: join(destination, relative(stage, installed.path)) };
	} finally {
		// Preserve the backup if restoring it failed.
		await rm(stage, { recursive: true, force: true });
		await removeEmptyDirectory(parent);
	}
}

export async function deletePackage(
	root: string,
	source: PackageSourceSpec,
	persist: () => Promise<void>,
): Promise<void> {
	const destination = identityDirectory(root, source);
	if (source.kind === "local" || !(await exists(destination))) return persist();
	const trash = await mkdtemp(join(root, ".remove-"));
	const moved = join(trash, "package");
	try {
		await rename(destination, moved);
		try {
			await persist();
		} catch (error) {
			await rollback(moved, destination, error);
		}
		await rm(moved, { recursive: true, force: true });
	} finally {
		if (!(await exists(moved))) await rm(trash, { recursive: true, force: true });
	}
}
