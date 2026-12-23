import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { getAgentPaths, getProjectPaths, TrustStore } from "../../src/config/index.ts";
import { addMcpServerConfig, loadMcpConfig, updateMcpServerConfig } from "../../src/mcp/config.ts";
import { getMcpToolExposure } from "../../src/mcp/exposure.ts";
import { loadMcpCommand } from "../../src/mcp/index.ts";
import { tempMcpDir } from "./fixture.ts";
import { mcpPeer, tool } from "./peer.ts";

async function writeConfig(path: string, config: unknown) {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, `\uFEFF${JSON.stringify(config)}`);
}

it("loads the four scopes in precedence order and gates both project files on trust", async () => {
	const cwd = await tempMcpDir();
	const homedir = await tempMcpDir();
	const agentDir = join(homedir, "agent");
	const native = getAgentPaths(agentDir).mcp;
	const project = getProjectPaths(cwd).mcp;
	await writeConfig(join(homedir, ".pi", "agent", "mcp.json"), {
		mcpServers: { shared: { command: "legacy-user" }, patch: { command: "legacy-patch" } },
	});
	await writeConfig(join(cwd, ".pi", "mcp.json"), {
		mcpServers: { shared: { command: "legacy-project" }, compatibility: { command: "study" } },
	});
	await writeConfig(native, { mcpServers: { shared: { command: "native-user" } } });
	await writeConfig(project, {
		autoEnableCodemode: false,
		mcpServers: {
			shared: { exposure: "deferred" },
			patch: { enabled: false },
			forbidden: { url: "https://fixture.invalid", auth: { provider: "openai" } },
		},
	});
	const untrusted = await loadMcpConfig({ cwd, homedir, agentDir, projectTrusted: false });
	expect(untrusted.servers.map((entry) => entry.name)).toEqual(["shared", "patch"]);
	const trusted = await loadMcpConfig({ cwd, homedir, agentDir, projectTrusted: true });
	expect(trusted.autoEnableCodemode).toBe(false);
	expect(trusted.servers.find(({ name }) => name === "shared")).toMatchObject({
		config: { command: "native-user", exposure: "deferred" },
		source: native,
		override: project,
	});
	expect(trusted.servers.find(({ name }) => name === "patch")?.config.enabled).toBe(false);
	expect(trusted.servers.find(({ name }) => name === "compatibility")?.compatibility).toBe(true);
	expect(trusted.errors).toEqual([expect.stringContaining("auth is only allowed")]);
});

it("keeps unrelated JSON during concurrent writes and treats prototype names as server entries", async () => {
	const path = getAgentPaths(await tempMcpDir()).mcp;
	await writeConfig(path, { unrelated: { value: 4 }, mcpServers: { existing: { command: "original", custom: true } } });
	await Promise.all([
		addMcpServerConfig(path, "__proto__", { command: "prototype" }),
		addMcpServerConfig(path, "constructor", { command: "constructor" }),
		updateMcpServerConfig(path, "existing", { enabled: false }),
	]);
	const text = await readFile(path, "utf8");
	expect(JSON.parse(text)).toEqual({
		unrelated: { value: 4 },
		mcpServers: {
			existing: { command: "original", custom: true, enabled: false },
			["__proto__"]: { command: "prototype" },
			constructor: { command: "constructor" },
		},
	});
});

it("uses exact overrides first, then the first star pattern with literal punctuation", () => {
	const config = {
		command: "fixture",
		exposure: "hidden",
		toolExposure: {
			"read_*": "direct",
			read_slow: "deferred",
			"*[x]": "codemode",
			"read_*end": "hidden",
		},
	} as const;
	expect(getMcpToolExposure(config, "read_slow")).toBe("deferred");
	expect(getMcpToolExposure(config, "read_/end")).toBe("direct");
	expect(getMcpToolExposure(config, "read[x]")).toBe("codemode");
	expect(getMcpToolExposure(config, "readx")).toBe("hidden");
});

it("adds, connects and lists, signs out, removes and disables CLI MCP", async () => {
	const cwd = await tempMcpDir();
	const agentDir = await tempMcpDir();
	const peer = await mcpPeer([tool("read_document")]);
	const logs: string[] = [];
	const errors: string[] = [];
	const options = {
		cwd,
		agentDir,
		homedir: cwd,
		log: (line: string) => logs.push(line),
		error: (line: string) => errors.push(line),
		createTransport: () => peer.client,
	};
	const { runMcpCommand } = await loadMcpCommand();
	expect(
		await runMcpCommand(["add", "fixture", "--url", "https://fixture.invalid/mcp", "--exposure", "direct"], options),
	).toBe(0);
	expect(await runMcpCommand(["list", "--json"], options)).toBe(0);
	expect(JSON.parse(logs.at(-1) ?? "")).toMatchObject({
		servers: [
			{
				name: "fixture",
				state: "connected",
				tools: ["read_document"],
				exposure: "direct",
			},
		],
	});
	expect(await runMcpCommand(["logout", "fixture"], options)).toBe(0);
	expect(logs.at(-1)).toContain("No stored credentials");
	expect(await runMcpCommand(["remove", "fixture"], options)).toBe(0);
	expect(await runMcpCommand(["list"], { ...options, disabled: true })).toBe(1);
	expect(errors).toEqual(["MCP is disabled"]);
});

it("rejects headers and OAuth credentials on public plaintext URLs before saving configuration", async () => {
	const cwd = await tempMcpDir();
	const errors: string[] = [];
	const { runMcpCommand } = await loadMcpCommand();
	for (const args of [
		["--header", "X-Secret=fixture"],
		["--bearer-token-env-var", "FIXTURE_TOKEN"],
		["--oauth-client-id", "fixture"],
	]) {
		expect(
			await runMcpCommand(["add", "fixture", "--url", "http://fixture.invalid/mcp", ...args], {
				cwd,
				agentDir: cwd,
				error: (line) => errors.push(line),
			}),
		).toBe(1);
	}
	expect(errors).toHaveLength(3);
	for (const error of errors) expect(error).toContain("HTTPS or a loopback");
	await expect(readFile(getAgentPaths(cwd).mcp)).rejects.toMatchObject({ code: "ENOENT" });
});

it("writes local CLI configuration and only connects it after saved trust", async () => {
	const cwd = await tempMcpDir();
	const agentDir = await tempMcpDir();
	const peer = await mcpPeer([]);
	let launches = 0;
	const options = {
		cwd,
		agentDir,
		homedir: cwd,
		log: () => undefined,
		createTransport: () => {
			launches++;
			return peer.client;
		},
	};
	const { runMcpCommand } = await loadMcpCommand();
	expect(await runMcpCommand(["add", "fixture", "-l", "--", "node", "--version"], options)).toBe(0);
	expect(await runMcpCommand(["list"], options)).toBe(0);
	expect(launches).toBe(0);
	await new TrustStore(agentDir).setProjectTrust(cwd, true);
	expect(await runMcpCommand(["list"], options)).toBe(0);
	expect(launches).toBe(1);
});

it("passes the help flags of a server command through and answers its own", async () => {
	const cwd = await tempMcpDir();
	const logs: string[] = [];
	const options = {
		cwd,
		agentDir: cwd,
		log: (line: string) => logs.push(line),
		error: (line: string) => logs.push(line),
	};
	const { runMcpCommand } = await loadMcpCommand();
	expect(await runMcpCommand(["add", "db", "--", "psql-mcp", "-h", "localhost"], options)).toBe(0);
	expect(await runMcpCommand(["add", "tool", "tool-mcp", "--help"], options)).toBe(0);
	expect(JSON.parse(await readFile(getAgentPaths(cwd).mcp, "utf8")).mcpServers).toEqual({
		db: { command: "psql-mcp", args: ["-h", "localhost"] },
		tool: { command: "tool-mcp", args: ["--help"] },
	});
	for (const args of [["--help"], ["add", "-h"], ["add", "other", "--help"], ["list", "-h"]]) {
		logs.length = 0;
		expect(await runMcpCommand(args, options)).toBe(0);
		expect(logs).toEqual([expect.stringContaining("Usage:")]);
	}
});
