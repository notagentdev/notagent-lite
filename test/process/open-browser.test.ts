import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import * as processes from "../../src/process/index.ts";

const url = "https://example.test/login?x=1&y=2";

function opener(event: "spawn" | "error" = "spawn") {
	const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
	const spawn = vi.fn(() => {
		queueMicrotask(() => child.emit(event, new Error("Launcher unavailable")));
		return child;
	});
	return { child, spawn };
}

it.each([
	{ platform: "darwin", command: "open", args: [url] },
	{ platform: "win32", command: "rundll32", args: ["url.dll,FileProtocolHandler", url] },
	{ platform: "linux", command: "xdg-open", args: [url] },
] as const)("launches $command directly with the web URL on $platform", async ({ platform, command, args }) => {
	const { child, spawn } = opener();
	await expect(processes.openBrowser(url, { platform, spawn, env: { DISPLAY: ":0" } })).resolves.toBe(true);
	expect(spawn).toHaveBeenCalledExactlyOnceWith(
		command,
		args,
		expect.objectContaining({ detached: true, shell: false, stdio: "ignore", cwd: expect.any(String) }),
	);
	expect(child.unref).toHaveBeenCalledOnce();
});

it.each(["file:///tmp/page", "javascript:alert(1)", "not a URL"])("refuses %s with a typed error", async (target) => {
	const { spawn } = opener();
	await expect(processes.openBrowser(target, { spawn })).rejects.toBeInstanceOf(processes.InvalidBrowserUrlError);
	expect(spawn).not.toHaveBeenCalled();
});

it("reports an unavailable launcher and skips Linux launch without a display", async () => {
	const { spawn } = opener("error");
	await expect(processes.openBrowser(url, { platform: "linux", spawn, env: { DISPLAY: ":0" } })).resolves.toBe(false);
	spawn.mockClear();
	await expect(processes.openBrowser(url, { platform: "linux", spawn, env: {} })).resolves.toBe(false);
	expect(spawn).not.toHaveBeenCalled();
});
