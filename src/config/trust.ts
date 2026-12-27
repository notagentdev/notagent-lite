import { mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { writeFileAtomic } from "../fs/index.ts";
import { formatJson, hasErrorCode, parseJsonObject, readOptionalFile, withFileLock } from "./files.ts";
import { getAgentPaths } from "./paths.ts";
import type {
	DefaultProjectTrust,
	ProjectTrustDecision,
	ProjectTrustEventResult,
	ProjectTrustStoreEntry,
	ProjectTrustUpdate,
} from "./types.ts";

export interface TrustOptions {
	hasResources?: boolean;
	trustOverride?: boolean;
	extensionResult?: ProjectTrustEventResult;
	decideWithExtensions?: () => Promise<ProjectTrustEventResult | undefined>;
	defaultProjectTrust?: () => Promise<DefaultProjectTrust>;
	prompt?: () => Promise<boolean | undefined>;
}

type TrustResolution = {
	decision: ProjectTrustDecision;
	source:
		| { kind: "invocation" | "extension" | "default" | "undecided" }
		| { kind: "saved"; path: string; inherited: boolean };
	hasResources: boolean;
};

function storedDecision(value: unknown): ProjectTrustDecision {
	if (value === "trusted") return true;
	if (value === "untrusted") return false;
	return null;
}

async function projectKey(cwd: string): Promise<string> {
	const path = resolve(cwd);
	try {
		return await realpath(path);
	} catch (error) {
		if (!hasErrorCode(error, "ENOENT")) throw error;
		const parent = dirname(path);
		return parent === path ? path : join(await projectKey(parent), basename(path));
	}
}

function pathKey(path: string): string {
	return process.platform === "win32" ? path.toLowerCase() : path;
}

function* ancestors(cwd: string) {
	for (let path = cwd; ; path = dirname(path)) {
		yield path;
		if (dirname(path) === path) return;
	}
}

export class TrustStore {
	private readonly path: string;

	constructor(agentDir: string) {
		this.path = getAgentPaths(resolve(agentDir)).trust;
	}

	private async read(): Promise<Record<string, unknown>> {
		const content = await readOptionalFile(this.path);
		return content === undefined ? {} : parseJsonObject(content);
	}

	private async getEntry(key: string): Promise<ProjectTrustStoreEntry | undefined> {
		const entries = new Map(Object.entries(await this.read()).map(([path, value]) => [pathKey(path), value]));
		for (const path of ancestors(key)) {
			const decision = storedDecision(entries.get(pathKey(path)));
			if (decision !== null) return { path, decision };
		}
	}

	async resolve(cwd: string, options: TrustOptions = {}): Promise<TrustResolution> {
		const hasResources = options.hasResources ?? false;
		if (options.trustOverride !== undefined)
			return { hasResources, decision: options.trustOverride, source: { kind: "invocation" } };

		const key = await projectKey(cwd);
		if (hasResources) {
			const result = options.extensionResult ?? (await options.decideWithExtensions?.());
			if (result?.trusted === "yes" || result?.trusted === "no") {
				const decision = result.trusted === "yes";
				if (result.remember) await this.update([{ path: key, decision }]);
				return { hasResources, decision, source: { kind: "extension" } };
			}
		}

		const saved = await this.getEntry(key);
		if (saved)
			return {
				hasResources,
				decision: saved.decision,
				source: { kind: "saved", path: saved.path, inherited: saved.path !== key },
			};
		if (hasResources) {
			const policy = await options.defaultProjectTrust?.();
			if (policy === "always" || policy === "never")
				return { hasResources, decision: policy === "always", source: { kind: "default" } };
			const decision = await options.prompt?.();
			if (decision !== undefined) {
				await this.update([{ path: key, decision }]);
				return { hasResources, decision, source: { kind: "saved", path: key, inherited: false } };
			}
		}
		return { hasResources, decision: null, source: { kind: "undecided" } };
	}

	async resolveProjectTrust(cwd: string, options?: TrustOptions): Promise<ProjectTrustDecision> {
		return (await this.resolve(cwd, options)).decision;
	}

	async isProjectTrusted(cwd: string, options?: TrustOptions): Promise<boolean> {
		return (await this.resolveProjectTrust(cwd, options)) === true;
	}

	async setProjectTrust(cwd: string, decision: ProjectTrustDecision): Promise<void> {
		await this.update([{ path: await projectKey(cwd), decision }]);
	}

	async getOptions(cwd: string) {
		const path = await projectKey(cwd);
		const parent = dirname(path);
		return [
			{ label: "Trust", savedPath: path, updates: [{ path, decision: true }] },
			...(parent === path
				? []
				: [
						{
							label: `Trust the parent folder (${parent})`,
							savedPath: parent,
							updates: [
								{ path: parent, decision: true },
								{ path, decision: null },
							],
						},
					]),
			{ label: "Do not trust", savedPath: path, updates: [{ path, decision: false }] },
		];
	}

	async update(updates: readonly ProjectTrustUpdate[]): Promise<void> {
		await mkdir(dirname(this.path), { mode: 0o700, recursive: true });
		await withFileLock(this.path, async (beforeRename) => {
			const entries = await this.read();
			for (const { path, decision } of updates) {
				for (const key of Object.keys(entries)) {
					if (pathKey(key) === pathKey(path)) delete entries[key];
				}
				if (decision !== null) entries[path] = decision ? "trusted" : "untrusted";
			}
			await writeFileAtomic(this.path, formatJson(entries), { mode: 0o600, beforeRename });
		});
	}
}
