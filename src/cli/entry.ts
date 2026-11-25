import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { fileURLToPath } from "node:url";
import { bindShutdownSignals, requestChildShutdown, signalExitCode } from "../process/index.ts";
import { parseArgs } from "./args.ts";
import { main, resolveMode } from "./main.ts";
import { isSubcommand } from "./subcommands.ts";

const outputDescriptor = 3;
const workerMarker = "BPI_INTERNAL_OUTPUT_WORKER";
async function isolateStdout(entryUrl: string, argv: readonly string[]): Promise<number> {
	// Extensions and their children inherit fd 1. The CLI writer alone uses the
	// inherited protocol descriptor, so native writes and inherited stdio are safe.
	const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(entryUrl), ...argv], {
		env: { ...process.env, [workerMarker]: "1" },
		stdio: [
			"inherit",
			process.stderr,
			"inherit",
			process.stdout,
			...(process.platform === "win32" ? ["ipc" as const] : []),
		],
	});
	let escalation: NodeJS.Timeout | undefined;
	const close = bindShutdownSignals(process, (signal) => {
		requestChildShutdown(child, signal);
		escalation ??= setTimeout(() => child.kill("SIGKILL"), 35_000);
	});
	const onExit = () => {
		if (child.connected) child.disconnect();
	};
	process.on("exit", onExit);
	try {
		return await new Promise<number>((resolve, reject) => {
			child.once("error", reject);
			child.once("exit", (code, signal) => {
				const signalCode = signal ? signalExitCode(signal) : undefined;
				resolve(code ?? signalCode ?? 1);
			});
		});
	} finally {
		clearTimeout(escalation);
		close();
		process.off("exit", onExit);
	}
}

export async function runEntry(entryUrl: string, argv: readonly string[]): Promise<number> {
	if (process.env[workerMarker] === "1") {
		delete process.env[workerMarker];
		const stdout = createWriteStream("", { fd: outputDescriptor, autoClose: false });
		const code = await main(argv, { stdout, ipcOnly: process.platform === "win32" && process.connected });
		process.exit(code);
	}
	if (isSubcommand(argv)) return isolateStdout(entryUrl, argv);
	const args = parseArgs(argv);
	if (args.version || args.diagnostics.length) return main(argv);
	const mode = resolveMode(args, process.stdin.isTTY, process.stdout.isTTY);
	return !args.help && mode === "interactive" && args.listModels === undefined
		? main(argv)
		: isolateStdout(entryUrl, argv);
}
