import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const APP_NAME = "notagent-lite";
export const CONFIG_DIR_NAME = ".notagent-lite";

function readVersion(): string {
	const manifest: { version?: unknown } = JSON.parse(
		readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
	);
	if (typeof manifest.version !== "string") throw new Error("package.json has no version");
	return manifest.version;
}

export const VERSION = readVersion();

export interface ConfigPathOptions {
	env?: NodeJS.ProcessEnv;
	homedir?: string;
	cwd?: string;
	path?: typeof path;
}

export function expandHome(input: string, home = homedir(), paths = path): string {
	if (input === "~") return home;
	if (input.startsWith("~/") || (paths.sep === "\\" && input.startsWith("~\\"))) {
		return paths.join(home, input.slice(2));
	}
	return input;
}

/** On POSIX the filesystem must follow symlinks before interpreting a later "..". */
export function attachmentPath(input: string, cwd: string): string {
	if (path.sep !== "/" || !input.split("/").includes("..")) return path.resolve(cwd, expandHome(input));
	if (input.startsWith("~/")) return `${homedir()}/${input.slice(2)}`;
	return path.isAbsolute(input) ? input : `${path.resolve(cwd)}/${input}`;
}

export function getAgentDir(options: ConfigPathOptions = {}): string {
	const { env = process.env, homedir: home = homedir(), cwd = process.cwd(), path: paths = path } = options;
	const override = env.NOTAGENT_LITE_AGENT_DIR;
	return override ? paths.resolve(cwd, expandHome(override, home, paths)) : paths.join(home, CONFIG_DIR_NAME, "agent");
}

function resourcePaths(dir: string, paths: typeof path) {
	return {
		extensions: paths.join(dir, "extensions"),
		skills: paths.join(dir, "skills"),
		prompts: paths.join(dir, "prompts"),
		themes: paths.join(dir, "themes"),
	};
}

function configPaths(dir: string, paths: typeof path) {
	return {
		dir,
		settings: paths.join(dir, "settings.json"),
		auth: paths.join(dir, "auth.json"),
		trust: paths.join(dir, "trust.json"),
		models: paths.join(dir, "models.json"),
		hooks: paths.join(dir, "hooks.json"),
		mcp: paths.join(dir, "mcp.json"),
		sessions: paths.join(dir, "sessions"),
		...resourcePaths(dir, paths),
	};
}

export function getAgentPaths(agentDir = getAgentDir(), paths = path) {
	return configPaths(agentDir, paths);
}

export function getProjectPaths(cwd = process.cwd(), paths = path) {
	return configPaths(paths.join(cwd, CONFIG_DIR_NAME), paths);
}

export function getPiAgentDir(home = homedir(), paths = path): string {
	return paths.join(home, ".pi", "agent");
}

/** Discovery callers opt into the project entry only after resolving trust. */
export function getPiCompatibilityPaths(options: ConfigPathOptions = {}) {
	const { homedir: home = homedir(), cwd = process.cwd(), path: paths = path } = options;
	return [
		{
			scope: "user",
			mcp: paths.join(getPiAgentDir(home, paths), "mcp.json"),
			...resourcePaths(getPiAgentDir(home, paths), paths),
		},
		{ scope: "project", mcp: paths.join(cwd, ".pi", "mcp.json"), ...resourcePaths(paths.join(cwd, ".pi"), paths) },
	] as const;
}
