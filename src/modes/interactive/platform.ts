import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getNativeClipboard } from "@notagent-lite/tui";
import type { ExternalEditResult } from "../../ui/index.ts";

export async function runChild(
	command: string,
	args: string[],
	options: Parameters<typeof spawn>[2],
	input?: string,
): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const child = spawn(command, args, options);
		child.once("error", reject);
		child.once("close", (code, signal) => {
			if (code === 0) resolve();
			else reject(new Error(`${command} exited with ${code ?? signal}`));
		});
		if (input !== undefined) {
			child.stdin?.once("error", reject);
			child.stdin?.end(input);
		}
	});
}

export async function copyText(text: string): Promise<void> {
	const clipboard = getNativeClipboard();
	if (clipboard?.setText) return clipboard.setText(text);
	const options = { stdio: ["pipe", "ignore", "ignore"] } as const;
	const [command, ...args] =
		process.platform === "darwin"
			? ["pbcopy"]
			: process.platform === "win32"
				? ["clip.exe"]
				: process.env.WAYLAND_DISPLAY
					? ["wl-copy"]
					: ["xclip", "-selection", "clipboard"];
	if (!command) throw new Error("Clipboard command unavailable");
	await runChild(command, args, { stdio: [...options.stdio] }, text);
}

export async function editExternally(
	text: string,
	command: string,
	cwd: string,
	signal: AbortSignal,
	handoff: (work: () => Promise<void>) => Promise<void>,
): Promise<ExternalEditResult> {
	const dir = await mkdtemp(join(tmpdir(), "notagent-lite-editor-"));
	try {
		const file = join(dir, "draft.txt");
		await writeFile(file, text, { mode: 0o600 });
		const windows = process.platform === "win32";
		await handoff(() =>
			runChild(
				windows
					? `${command} "%NOTAGENT_LITE_INTERACTIVE_EDITOR_FILE%"`
					: `${command} "$NOTAGENT_LITE_INTERACTIVE_EDITOR_FILE"`,
				[],
				{
					cwd,
					shell: true,
					stdio: "inherit",
					env: { ...process.env, NOTAGENT_LITE_INTERACTIVE_EDITOR_FILE: file },
					signal,
				},
			),
		);
		const edited = await readFile(file, "utf8");
		return edited === text ? { kind: "unchanged" } : { kind: "complete", text: edited };
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
