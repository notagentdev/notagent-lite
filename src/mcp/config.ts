import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { isMcpServerOverride, mcpNamespace } from "@earendil-works/pi-mcp";
import {
	getAgentPaths,
	getPiCompatibilityPaths,
	getProjectPaths,
	isRecord,
	linkedFile,
	parseJsonObject,
	readOptionalFile,
	withFileLock,
} from "../config/index.ts";
import type { McpExposure, McpServerConfig } from "../extensions/index.ts";
import { writeFileAtomic } from "../fs/index.ts";
import { validateMcpServerConfig } from "./validation.ts";

export interface McpServerEntry {
	name: string;
	config: McpServerConfig;
	/** Config file that defined the entry, or the path of the extension that registered it. */
	source: string;
	/**
	 * The global or the project `mcp.json`, or `extension` for servers registered with
	 * `pi.registerMcpServer()`. Changes to extension servers are not saved.
	 */
	compatibility?: boolean;
	scope: "global" | "project" | "extension";
	/** An `mcp.json` with an override of this server's `enabled`, `exposure`, or `toolExposure`. */
	override?: string;
	compatibilityOverride?: boolean;
}

export interface LoadedMcpConfig {
	servers: McpServerEntry[];
	/** Activate the codemode tool when `codemode` servers connect. Default: true. */
	autoEnableCodemode?: boolean;
	errors: string[];
	globalConfig: string;
	/** The project `mcp.json` when the project is trusted, where `/mcp` saves project overrides. */
	projectConfig?: string;
}

const OVERRIDE_KEYS = ["enabled", "exposure", "toolExposure"];

interface McpConfigState {
	servers: Map<string, McpServerEntry>;
	namespaces: Map<string, string>;
	autoEnableCodemode?: boolean;
	errors: string[];
}

async function readConfigFile(
	path: string,
	scope: "global" | "project",
	state: McpConfigState,
	compatibility: boolean,
): Promise<void> {
	const { servers, errors } = state;
	let parsed: unknown;
	try {
		const text = await readOptionalFile(path);
		if (text === undefined) return;
		parsed = parseJsonObject(text);
	} catch (error) {
		errors.push(`${path}: ${error instanceof SyntaxError ? "invalid JSON" : String(error)}`);
		return;
	}
	if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
		errors.push(`${path}: expected an object with an "mcpServers" object`);
		return;
	}
	if (typeof parsed.autoEnableCodemode === "boolean") state.autoEnableCodemode = parsed.autoEnableCodemode;
	else if (parsed.autoEnableCodemode !== undefined) errors.push(`${path}: autoEnableCodemode must be a boolean`);
	for (const [name, value] of Object.entries(parsed.mcpServers ?? {})) {
		const base = servers.get(name);
		if (
			(scope === "project" || (!compatibility && base?.compatibility)) &&
			isRecord(value) &&
			isMcpServerOverride(value)
		) {
			const extra = Object.keys(value).filter((key) => !OVERRIDE_KEYS.includes(key));
			if (!base) {
				errors.push(`${path}: server "${name}" needs "command" or "url", or a global server to override`);
			} else if (extra.length > 0) {
				errors.push(`${path}: server "${name}": an override can only set ${OVERRIDE_KEYS.join(", ")}`);
			} else {
				const config = validateMcpServerConfig(name, { ...base.config, ...value });
				if (typeof config === "string") errors.push(`${path}: ${config}`);
				else servers.set(name, { ...base, config, override: path, compatibilityOverride: compatibility });
			}
			continue;
		}
		const config = validateMcpServerConfig(name, value);
		if (typeof config === "string") {
			errors.push(`${path}: ${config}`);
			continue;
		}
		// Names that differ only in `-` and `_` would share a namespace.
		const namespace = mcpNamespace(name);
		const clash = state.namespaces.get(namespace);
		if (clash && clash !== name) {
			errors.push(`${path}: server "${name}" conflicts with "${clash}"`);
			continue;
		}
		if (scope === "project" && "url" in config && config.auth) {
			errors.push(`${path}: server "${name}": auth is only allowed in the global mcp.json`);
			continue;
		}
		state.namespaces.set(namespace, name);
		servers.set(name, { name, config, source: path, scope, compatibility });
	}
}

/**
 * Load global and (when trusted) project MCP configuration. Disabled servers are included with
 * `enabled: false`, so they can be enabled again.
 */
export async function loadMcpConfig(options: {
	agentDir: string;
	cwd: string;
	projectTrusted: boolean;
	homedir?: string;
}): Promise<LoadedMcpConfig> {
	const state: McpConfigState = { servers: new Map(), namespaces: new Map(), errors: [] };
	const [piUser, piProject] = getPiCompatibilityPaths(options);
	const projectConfig = options.projectTrusted ? getProjectPaths(options.cwd).mcp : undefined;
	await readConfigFile(piUser.mcp, "global", state, true);
	if (projectConfig) await readConfigFile(piProject.mcp, "project", state, true);
	const globalConfig = getAgentPaths(options.agentDir).mcp;
	await readConfigFile(globalConfig, "global", state, false);
	if (projectConfig) await readConfigFile(projectConfig, "project", state, false);
	return {
		servers: [...state.servers.values()],
		...(state.autoEnableCodemode === undefined ? {} : { autoEnableCodemode: state.autoEnableCodemode }),
		errors: state.errors,
		globalConfig,
		...(projectConfig ? { projectConfig } : {}),
	};
}

/** Settings `/mcp` changes. `enabled: true` and `exposure: "codemode"` are the defaults and remove the key. */
export interface McpServerConfigPatch {
	enabled?: boolean;
	exposure?: McpExposure;
}

/**
 * Change one server's settings in the `mcp.json` that defines or overrides it. With `override`, a
 * missing entry is added as an override. Overrides keep default values to replace the inherited
 * settings. Other content is kept; the file is rewritten with its indentation.
 */
export async function updateMcpServerConfig(
	path: string,
	name: string,
	patch: McpServerConfigPatch,
	options: { override?: boolean } = {},
): Promise<void> {
	await editMcpServers(path, (servers, parsed) => {
		let server = servers && Object.hasOwn(servers, name) ? servers[name] : undefined;
		if (server === undefined && options.override) {
			server = {};
			parsed.mcpServers = { ...servers, [name]: server };
		}
		if (!isRecord(server)) throw new Error(`${path} does not define MCP server "${name}"`);
		const keepDefaults = isMcpServerOverride(server);
		if (patch.enabled !== undefined) {
			if (patch.enabled && !keepDefaults) delete server.enabled;
			else server.enabled = patch.enabled;
		}
		if (patch.exposure !== undefined) {
			if (patch.exposure === "codemode" && !keepDefaults) delete server.exposure;
			else server.exposure = patch.exposure;
		}
		return true;
	});
}

/**
 * Add a server to an `mcp.json`, creating the file when missing. An existing entry with the same
 * name is replaced. Returns true when an entry was replaced.
 */
export async function addMcpServerConfig(path: string, name: string, config: McpServerConfig): Promise<boolean> {
	let replaced = false;
	await editMcpServers(path, (servers, parsed) => {
		const target = servers ?? {};
		replaced = Object.hasOwn(target, name);
		parsed.mcpServers = { ...target, [name]: config };
		return true;
	});
	return replaced;
}

/** Remove a server from an `mcp.json`. Returns false when the file does not define it. */
export async function removeMcpServerConfig(path: string, name: string): Promise<boolean> {
	if ((await readOptionalFile(path)) === undefined) return false;
	let removed = false;
	await editMcpServers(path, (servers) => {
		if (!servers || !Object.hasOwn(servers, name)) return false;
		delete servers[name];
		removed = true;
		return true;
	});
	return removed;
}

/**
 * Read an `mcp.json` (an empty config when missing), let `edit` change its `mcpServers`, and write
 * it back with its indentation when `edit` returns true. Other content is kept.
 */
async function editMcpServers(
	path: string,
	edit: (servers: Record<string, unknown> | undefined, parsed: Record<string, unknown>) => boolean,
): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const file = await linkedFile(path);
	await withFileLock(file, async (beforeRename) => {
		const text = await readOptionalFile(file);
		const parsed = text === undefined ? {} : parseJsonObject(text);
		if (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers)) {
			throw new Error(`${path}: expected an "mcpServers" object`);
		}
		if (!edit(isRecord(parsed.mcpServers) ? parsed.mcpServers : undefined, parsed)) return;
		const indent = (text && /^([ 	]+)\S/m.exec(text)?.[1]) || "  ";
		await writeFileAtomic(
			file,
			`${JSON.stringify(parsed, null, indent)}
`,
			{ mode: 0o600, beforeRename },
		);
	});
}
