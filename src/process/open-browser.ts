import { spawn } from "node:child_process";
import { parse } from "node:path";

export class InvalidBrowserUrlError extends Error {
	constructor() {
		super("Browser links must be absolute HTTP or HTTPS URLs.");
		this.name = "InvalidBrowserUrlError";
	}
}

interface BrowserOptions {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	spawn?: (
		command: string,
		args: readonly string[],
		options: { cwd: string; env: NodeJS.ProcessEnv; detached: true; shell: false; stdio: "ignore"; windowsHide: true },
	) => {
		once(event: "spawn" | "error", listener: () => void): void;
		unref(): void;
	};
}

/** Returns whether the launcher started. It does not wait for the browser to exit. */
export async function openBrowser(url: string, options: BrowserOptions = {}): Promise<boolean> {
	const parsed = URL.parse(url);
	if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) throw new InvalidBrowserUrlError();

	const { platform = process.platform, env = process.env, spawn: launch = spawn } = options;
	const desktop = platform === "darwin" || platform === "win32";
	if (!desktop && !env.DISPLAY && !env.WAYLAND_DISPLAY && !env.WSL_INTEROP) return false;

	const [command, args] =
		platform === "darwin"
			? ["open", [parsed.href]]
			: platform === "win32"
				? ["rundll32", ["url.dll,FileProtocolHandler", parsed.href]]
				: ["xdg-open", [parsed.href]];
	try {
		const child = launch(command, args, {
			cwd: parse(process.execPath).root,
			env,
			detached: true,
			shell: false,
			stdio: "ignore",
			windowsHide: true,
		});
		return await new Promise<boolean>((resolve) => {
			child.once("error", () => resolve(false));
			child.once("spawn", () => {
				child.unref();
				resolve(true);
			});
		});
	} catch {
		return false;
	}
}
