import { win32 } from "node:path";
import { expect, it, vi } from "vitest";
import { execExtensionCommand } from "../../src/extensions/exec.ts";
import type { SpawnProcess } from "../../src/process/index.ts";

it.each([
	["win32", "npm", "ENOENT", true],
	["win32", "npm.cmd", "EINVAL", true],
	["win32", "missing.exe", "EACCES", false],
	["darwin", "npm", "ENOENT", false],
] as const)("explains unsupported command shims for %s %s (%s)", async (platform, command, code, hint) => {
	const cwd = win32.join("D:\\", "workspace");
	const launch = vi.fn<SpawnProcess>((file) => {
		throw Object.assign(new Error(`spawn ${file} ${code}`), { code });
	});
	const result = await execExtensionCommand(cwd, command, ["--version"], undefined, {
		platform,
		env: {},
		spawn: launch,
	});
	expect(result.code).toBe(1);
	expect(result.stderr).toContain(`spawn ${command} ${code}`);
	expect(result.stderr.includes(".cmd/.bat")).toBe(hint);
	expect(launch.mock.calls).toHaveLength(1);
});
