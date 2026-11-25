import { readFile } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { expect, it } from "vitest";
import {
	APP_NAME,
	CONFIG_DIR_NAME,
	getAgentDir,
	getAgentPaths,
	getPiCompatibilityPaths,
	getProjectPaths,
	VERSION,
} from "../../src/config/index.ts";

it("uses the package version and resolves POSIX configuration and compatibility paths", async () => {
	const packageJson = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
	expect(VERSION).toBe(packageJson.version);
	expect(APP_NAME).toBe("notagent-lite");
	expect(CONFIG_DIR_NAME).toBe(".notagent-lite");
	const options = { cwd: "/code/project", homedir: "/home/dev", env: {}, path: posix };
	const agentDir = getAgentDir(options);
	expect(agentDir).toBe("/home/dev/.notagent-lite/agent");
	expect(getAgentDir({ ...options, env: { NOTAGENT_LITE_AGENT_DIR: "~/custom" } })).toBe("/home/dev/custom");
	expect(getAgentDir({ ...options, env: { NOTAGENT_LITE_AGENT_DIR: "custom" } })).toBe("/code/project/custom");
	expect(getAgentPaths(agentDir, posix)).toEqual({
		dir: agentDir,
		settings: `${agentDir}/settings.json`,
		auth: `${agentDir}/auth.json`,
		trust: `${agentDir}/trust.json`,
		models: `${agentDir}/models.json`,
		hooks: `${agentDir}/hooks.json`,
		mcp: `${agentDir}/mcp.json`,
		sessions: `${agentDir}/sessions`,
		extensions: `${agentDir}/extensions`,
		skills: `${agentDir}/skills`,
		prompts: `${agentDir}/prompts`,
		themes: `${agentDir}/themes`,
	});
	expect(getProjectPaths(options.cwd, posix).settings).toBe("/code/project/.notagent-lite/settings.json");
	expect(getPiCompatibilityPaths(options)).toEqual([
		{
			scope: "user",
			mcp: "/home/dev/.pi/agent/mcp.json",
			extensions: "/home/dev/.pi/agent/extensions",
			skills: "/home/dev/.pi/agent/skills",
			prompts: "/home/dev/.pi/agent/prompts",
			themes: "/home/dev/.pi/agent/themes",
		},
		{
			scope: "project",
			mcp: "/code/project/.pi/mcp.json",
			extensions: "/code/project/.pi/extensions",
			skills: "/code/project/.pi/skills",
			prompts: "/code/project/.pi/prompts",
			themes: "/code/project/.pi/themes",
		},
	]);
});

it("expands either Windows home separator and keeps drive and UNC paths", () => {
	const options = { cwd: "D:\\code", homedir: "C:\\Users\\Dev", path: win32 };
	expect(getAgentDir({ ...options, env: {} })).toBe("C:\\Users\\Dev\\.notagent-lite\\agent");
	for (const override of ["~\\custom", "~/custom"]) {
		expect(getAgentDir({ ...options, env: { NOTAGENT_LITE_AGENT_DIR: override } })).toBe("C:\\Users\\Dev\\custom");
	}
	expect(getAgentDir({ ...options, env: { NOTAGENT_LITE_AGENT_DIR: "relative" } })).toBe("D:\\code\\relative");
	expect(getAgentDir({ ...options, env: { NOTAGENT_LITE_AGENT_DIR: "\\\\server\\share" } })).toBe(
		"\\\\server\\share\\",
	);
	expect(getProjectPaths(options.cwd, win32).hooks).toBe("D:\\code\\.notagent-lite\\hooks.json");
	expect(getPiCompatibilityPaths(options)[1].skills).toBe("D:\\code\\.pi\\skills");
});
