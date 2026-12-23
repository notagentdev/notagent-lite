import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { SettingsManager } from "../../src/config/index.ts";
import { PackageManager } from "../../src/packages/index.ts";
import { execFileCaptured } from "../../src/process/index.ts";
import { windowsOnly } from "../platform.ts";
import { platformWorkspace } from "./workspace.ts";

windowsOnly("requires Windows").suite("Windows package installation", () => {
	const workspace = platformWorkspace();

	test("installs an offline tarball when npm is exposed as a .cmd shim", { timeout: 30_000 }, async () => {
		const cwd = workspace();
		const source = join(cwd, "package source");
		await mkdir(source);
		await writeFile(join(source, "package.json"), JSON.stringify({ name: "windows-fixture", version: "1.0.0" }));
		await writeFile(join(source, "index.js"), "export default 'installed on Windows';\n");

		const shim = await execFileCaptured("where.exe", ["npm.cmd"], { cwd, timeoutMs: 15_000, maxBytes: 4096 });
		expect(shim.outcome, JSON.stringify(shim)).toEqual({ kind: "exited", code: 0, drained: true });
		expect(shim.stdout.trim()).toMatch(/\\npm\.cmd$/im);
		const npm = process.env.npm_execpath;
		if (!npm) throw new Error("npm_execpath is required to create the fixture tarball via npx");
		const pack = await execFileCaptured(
			process.execPath,
			[npm, "pack", "--offline", "--ignore-scripts", "--pack-destination", cwd],
			{ cwd: source, timeoutMs: 10_000, maxBytes: 8192 },
		);
		expect(pack.outcome, JSON.stringify(pack)).toEqual({ kind: "exited", code: 0, drained: true });

		const agentDir = join(cwd, "agent");
		const settingsManager = await SettingsManager.create(cwd, agentDir);
		const manager = new PackageManager({ cwd, agentDir, settingsManager });
		vi.stubEnv("npm_config_offline", "true");
		vi.stubEnv("npm_config_cache", join(cwd, "npm cache"));
		try {
			const result = await manager.install(`npm:file:${join(cwd, "windows-fixture-1.0.0.tgz")}`);
			expect(result, JSON.stringify(result)).toMatchObject({ status: "installed", revision: "1.0.0" });
			if (!result.installedPath) throw new Error(`No installation directory: ${JSON.stringify(result)}`);
			expect(await readFile(join(result.installedPath, "index.js"), "utf8")).toBe(
				"export default 'installed on Windows';\n",
			);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});
