import { mkdir, realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { writeFileAtomic } from "../fs/index.ts";
import { formatJson, hasErrorCode, parseJsonObject, readOptionalFile, withFileLock } from "./files.ts";
import { getAgentPaths } from "./paths.ts";
import type { ProjectTrustDecision, ProjectTrustEventResult } from "./types.ts";

export interface TrustOptions {
	trustOverride?: boolean;
	extensionResult?: ProjectTrustEventResult;
}

function storedDecision(value: unknown): ProjectTrustDecision {
	if (value === "trusted") return true;
	if (value === "untrusted") return false;
	return null;
}

async function projectKey(cwd: string): Promise<string> {
	try {
		return await realpath(cwd);
	} catch (error) {
		if (!hasErrorCode(error, "ENOENT")) throw error;
		return resolve(cwd);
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

	async resolveProjectTrust(cwd: string, options: TrustOptions = {}): Promise<ProjectTrustDecision> {
		if (options.trustOverride !== undefined) return options.trustOverride;
		const key = await projectKey(cwd);
		const stored = storedDecision((await this.read())[key]);
		if (stored !== null) return stored;

		const result = options.extensionResult;
		if (!result || result.trusted === "undecided") return null;
		const trusted = result.trusted === "yes";
		if (!result.remember) return trusted;
		return this.update(key, trusted, true);
	}

	async isProjectTrusted(cwd: string, options?: TrustOptions): Promise<boolean> {
		return (await this.resolveProjectTrust(cwd, options)) === true;
	}

	async setProjectTrust(cwd: string, decision: ProjectTrustDecision): Promise<void> {
		await this.update(await projectKey(cwd), decision);
	}

	private async update(
		key: string,
		decision: ProjectTrustDecision,
		onlyIfUndecided = false,
	): Promise<ProjectTrustDecision> {
		await mkdir(dirname(this.path), { mode: 0o700, recursive: true });
		return withFileLock(this.path, async () => {
			const entries = await this.read();
			const current = storedDecision(entries[key]);
			if (onlyIfUndecided && current !== null) return current;
			if (decision === null) delete entries[key];
			else entries[key] = decision ? "trusted" : "untrusted";
			await writeFileAtomic(this.path, formatJson(entries), { mode: 0o600 });
			return decision;
		});
	}
}
