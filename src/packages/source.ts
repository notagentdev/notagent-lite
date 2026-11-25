import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandHome } from "../config/index.ts";

export type PackageSourceSpec = { identity: string; source: string } & (
	| { kind: "local"; path: string }
	| { kind: "npm"; name: string; spec: string; selector: string }
	| { kind: "tarball"; spec: string; path: string }
	| { kind: "git"; url: string; ref?: string }
);

const npmName = "[a-zA-Z0-9~][a-zA-Z0-9._~-]*";
const npmSpec = new RegExp(`^((?:@${npmName}/)?${npmName})(?:@(.+))?$`);
const version = String.raw`[vV]?(?:\d+|[xX*])(?:\.(?:\d+|[xX*])){0,2}(?:-[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?`;
const comparator = `(?:(?:[~^]=?|[<>]=?|=) *)?${version}`;
const rangePart = `(?:${version} +- +${version}|${comparator}(?: +${comparator})*)`;
const npmRange = new RegExp(`^${rangePart}(?: *\\|\\| *${rangePart})*$`);
const gitHost = "[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?";
const gitUser = "[a-zA-Z0-9_][a-zA-Z0-9_.-]*";
const gitRemote = new RegExp(`^(https?|ssh|git)://(?:(${gitUser})@)?(${gitHost})(?::([0-9]{1,5}))?/(.+)$`, "i");
const gitScp = new RegExp(`^(${gitUser})@(${gitHost}):(.+)$`);
const gitShort = new RegExp(`^(${gitHost})/(.+)$`);
const repoPart = /^[a-zA-Z0-9_.][a-zA-Z0-9_.-]*$/;
const gitRef = /^[a-zA-Z0-9_][a-zA-Z0-9_./+-]*$/;
const localKey = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path);

function invalid(kind: string, source: string): Error {
	return new Error(`Invalid ${kind} package source: ${JSON.stringify(source)}`);
}

function refParts(path: string, source: string) {
	const [repo, ref] = path.split(/[@#]/, 2);
	if (
		repo === undefined ||
		(ref !== undefined &&
			((path !== `${repo}@${ref}` && path !== `${repo}#${ref}`) ||
				!gitRef.test(ref) ||
				ref.includes("..") ||
				ref.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock")) ||
				ref.endsWith(".")))
	) {
		throw invalid("git", source);
	}
	return { repo, ref };
}

function parseGit(source: string, input: string): PackageSourceSpec {
	if (input.startsWith("file://")) {
		const { repo, ref } = refParts(input, source);
		// File transport is explicit and uses a local absolute path, with no URL authority.
		if (!/^file:\/\/\/[a-zA-Z0-9_.:/%~-]+$/.test(repo) || /%(?![\da-fA-F]{2})/.test(repo)) {
			throw invalid("git", source);
		}
		const path = decodeURIComponent(repo.slice("file://".length));
		if (!/^\/[a-zA-Z0-9_.:/ ~-]+$/.test(path) || path.split("/").some((part) => part === ".." || part === ".")) {
			throw invalid("git", source);
		}
		return { kind: "git", source, identity: `git:file:${localKey(fileURLToPath(repo))}`, url: repo, ref };
	}

	const remote = gitRemote.exec(input);
	const scp = gitScp.exec(input);
	const short = gitShort.exec(input);
	const protocol = remote?.[1]?.toLowerCase();
	const user = remote?.[2] ?? scp?.[1];
	const host = (remote?.[3] ?? scp?.[2] ?? short?.[1])?.toLowerCase();
	const port = remote?.[4];
	const path = remote?.[5] ?? scp?.[3] ?? short?.[2];
	if (
		!host ||
		!path ||
		host.includes("..") ||
		(short && !host.includes(".") && host !== "localhost") ||
		(user && protocol !== undefined && protocol !== "ssh") ||
		(port !== undefined && (Number(port) < 1 || Number(port) > 65535))
	) {
		throw invalid("git", source);
	}

	const { repo, ref } = refParts(path, source);
	const repository = repo.replace(/\/$/, "");
	const normalized = repository.replace(/\.git$/, "");
	const parts = normalized.split("/");
	if (parts.length < 2 || parts.some((part) => !repoPart.test(part) || part.endsWith("."))) {
		throw invalid("git", source);
	}
	const defaultPort = protocol === "ssh" ? 22 : protocol === "http" ? 80 : protocol === "git" ? 9418 : 443;
	const authority = port && Number(port) !== defaultPort ? `${host}:${Number(port)}` : host;
	const url = scp
		? `${user}@${host}:${repository}`
		: `${protocol ?? "https"}://${user ? `${user}@` : ""}${authority}/${repository}`;
	return { kind: "git", source, identity: `git:${url}`, url, ref };
}

/** Locate pre-transport-identity installations for verification against their checkout origin. */
export function legacyGitIdentity(url: string): string | undefined {
	const remote = gitRemote.exec(url);
	const scp = gitScp.exec(url);
	const host = remote?.[3] ?? scp?.[2];
	const port = remote?.[4];
	const path = remote?.[5] ?? scp?.[3];
	if (host === undefined || path === undefined) return undefined;
	return `git:${host}${port ? `:${port}` : ""}/${path.replace(/\.git$/, "")}`;
}

/** Relative paths use the supplied settings directory (or the CLI working directory). */
export function parsePackageSource(input: string, baseDir: string, homeDir?: string): PackageSourceSpec {
	const source = input.trim();
	if (!source || source.startsWith("-") || /[\x00-\x1f\x7f]/.test(input)) throw invalid("pi", input);
	if (source.startsWith("npm:file:")) {
		const reference = source.slice("npm:file:".length);
		if (reference.startsWith("//") && !/^\/\/\/[^/]/.test(reference)) throw invalid("npm tarball", source);
		const path = reference.startsWith("//") ? fileURLToPath(`file:${reference}`) : expandHome(reference, homeDir);
		if (
			!path ||
			path.startsWith("-") ||
			!/\.tgz$/.test(path) ||
			!/^[-\p{L}\p{N} _.,+@~:/\\]+$/u.test(path) ||
			path.split(/[/\\]/).includes("..") ||
			(process.platform !== "win32" && path.includes("\\")) ||
			(!isAbsolute(path) && path.includes(":"))
		) {
			throw invalid("npm tarball", source);
		}
		const absolute = resolve(baseDir, path);
		return {
			kind: "tarball",
			source: `npm:file:${absolute}`,
			identity: `npm:file:${localKey(absolute)}`,
			spec: `file:${absolute}`,
			path: absolute,
		};
	}
	if (source.startsWith("npm:")) {
		const [, name, value] = npmSpec.exec(source.slice(4).trim()) ?? [];
		const selector = value?.trim() ?? "";
		if (
			!name ||
			name.length > 214 ||
			(value !== undefined &&
				(!selector ||
					selector.length > 512 ||
					selector.startsWith("-") ||
					(!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(selector) && !npmRange.test(selector))))
		) {
			throw invalid("npm", source);
		}
		const spec = selector ? `${name}@${selector}` : name;
		return { kind: "npm", source: `npm:${spec}`, name, spec, selector, identity: `npm:${name}` };
	}
	if (source.startsWith("git:") || /^(?:https?|ssh|git):\/\/|^[^/\\]+@[^/\\]+:/i.test(source)) {
		return parseGit(
			source,
			source.startsWith("git:") && !source.startsWith("git://") ? source.slice(4).trim() : source,
		);
	}
	if (!source.startsWith("file://") && !isAbsolute(source) && /^[a-z][a-z\d+.-]*:/i.test(source)) {
		throw invalid("pi", source);
	}
	const path = resolve(baseDir, source.startsWith("file://") ? fileURLToPath(source) : expandHome(source, homeDir));
	if (path.includes("\0")) throw invalid("local", source);
	return { kind: "local", source: path, identity: `local:${localKey(path)}`, path };
}

const exactVersion = /^[vV]?\d+\.\d+\.\d+(?:-[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/;

export function isNpmRange(selector: string): boolean {
	return npmRange.test(selector) && !exactVersion.test(selector);
}
