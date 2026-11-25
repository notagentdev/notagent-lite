import { beforeEach, expect, test, vi } from "vitest";
import { resolveWindowsCommand } from "../../src/process/windows-command.ts";

const { files } = vi.hoisted(() => ({ files: new Set<string>() }));
vi.mock("node:fs/promises", () => ({
	async stat(path: string) {
		if (files.has(path)) return { isFile: () => true };
		throw Object.assign(new Error(`No file at ${path}`), { code: "ENOENT" });
	},
}));

const cwd = "C:\\work";
const appData = "C:\\Users\\fixture\\AppData\\Roaming";
const quoted = '{"a":"b&c"}';

beforeEach(() => files.clear());

test("refuses quoted input for a batch file that is outside the known npm locations", async () => {
	files.add(`${cwd}\\custom.CMD`);
	await expect(resolveWindowsCommand("custom", [quoted], cwd, { PATHEXT: ".CMD" }, {})).rejects.toThrow(
		"Windows batch arguments cannot contain double quotes outside npm shims",
	);
});

test.each([
	{ dir: "C:\\work\\node_modules\\.bin", name: "tool", node: false },
	{ dir: "C:\\Program Files\\nodejs", name: "npm", node: true },
	{ dir: "C:\\Program Files\\nodejs", name: "npx", node: true },
	{ dir: `${appData}\\npm`, name: "tool", node: false },
])("escapes quoted arguments for two cmd parses through $dir\\$name", async ({ dir, name, node }) => {
	// Win32 resolves .CMD from PATHEXT, and its filesystem ignores extension case.
	files.add(`${dir}\\${name}.CMD`);
	if (node) files.add(`${dir}\\node.exe`);
	const launch = await resolveWindowsCommand(name, [quoted], cwd, { PATH: dir, PATHEXT: ".CMD" }, { APPDATA: appData });
	expect(launch.windowsVerbatimArguments).toBe(true);
	expect(launch.args.slice(0, 4)).toEqual(["/d", "/v:off", "/s", "/c"]);
	expect(launch.args[4]).toContain("b^^^&c");
});
