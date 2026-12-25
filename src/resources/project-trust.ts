import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getAgentDir, getPiCompatibilityPaths, getProjectPaths } from "../config/index.ts";
import { getProjectContextPaths } from "./context-files.ts";
import { isMissing, projectAgentsSkillPaths, SYSTEM_PROMPT_FILES } from "./discovery.ts";

/** Conventional project entry points. Configured paths and packages enter through settings.json. */
export async function getProjectTrustPaths(cwd: string, agentDir = getAgentDir()): Promise<string[]> {
	const notagentLite = getProjectPaths(cwd);
	const [, pi] = getPiCompatibilityPaths({ cwd });
	const [agentSkills, context] = await Promise.all([
		projectAgentsSkillPaths(resolve(cwd), homedir()),
		getProjectContextPaths(cwd, agentDir),
	]);
	return [
		notagentLite.settings,
		notagentLite.hooks,
		notagentLite.mcp,
		pi.mcp,
		notagentLite.extensions,
		notagentLite.skills,
		notagentLite.prompts,
		notagentLite.themes,
		...Object.values(SYSTEM_PROMPT_FILES).map((name) => join(notagentLite.dir, name)),
		pi.skills,
		pi.prompts,
		join(resolve(cwd), ".claude", "settings.json"),
		join(resolve(cwd), ".claude", "settings.local.json"),
		...agentSkills,
		...context,
	];
}

export async function hasTrustRequiringProjectResources(cwd: string, agentDir?: string): Promise<boolean> {
	const paths = await getProjectTrustPaths(cwd, agentDir);
	const present = await Promise.all(
		paths.map(async (path) => {
			try {
				await stat(path);
				return true;
			} catch (error) {
				if (isMissing(error)) return false;
				throw error;
			}
		}),
	);
	return present.some(Boolean);
}
