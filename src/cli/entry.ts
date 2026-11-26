import { spawn } from "node:child_process";
import { createWriteStream, fstatSync } from "node:fs";
import { Socket } from "node:net";
import type { Writable } from "node:stream";
import { isatty, WriteStream } from "node:tty";
import { fileURLToPath } from "node:url";
import {
	bindShutdownSignals,
	requestChildShutdown,
	signalExitCode,
	WINDOWS_SHUTDOWN_GRACE_MS,
} from "../process/index.ts";
import { parseArgs } from "./args.ts";
import { main, resolveMode } from "./main.ts";
import { isSubcommand } from "./subcommands.ts";

const outputDescriptor = 3;
const workerMarker = "NOTAGENT_LITE_INTERNAL_OUTPUT_WORKER";

export function openModeOutput(
	fd: number,
	{
		platform = process.platform,
		isConsole = isatty,
		openConsole = (fd: number) => new WriteStream(fd),
	}: {
		platform?: NodeJS.Platform;
		isConsole?: (fd: number) => boolean;
		openConsole?: (fd: number) => Writable;
	} = {},
): Writable {
	if (platform === "win32" && isConsole(fd)) return openConsole(fd);
	const stat = fstatSync(fd);
	if (stat.isFIFO() || stat.isSocket()) return new Socket({ fd, readable: false, writable: true });
	return createWriteStream("", { fd, autoClose: false });
}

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
	const forward: Parameters<typeof bindShutdownSignals>[1] = (signal) => {
		requestChildShutdown(child, signal);
		escalate();
	};
	const escalate = () => {
		escalation ??= setTimeout(() => child.kill("SIGKILL"), 35_000);
	};
	const windows = process.platform === "win32";
	// The attached Windows worker receives the same console event. Forwarding it
	// as IPC as well would turn one Ctrl+C into RPC's forced second interrupt.
	const close = bindShutdownSignals(
		process,
		windows ? escalate : forward,
		process.platform,
		windows && process.connected,
		forward,
	);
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
		const stdout = openModeOutput(outputDescriptor);
		const windows = process.platform === "win32";
		const ipcOnly = windows && process.connected;
		let deadline: NodeJS.Timeout | undefined;
		// main owns graceful shutdown. Bound the worker even if a pending output write never completes.
		const closeSignals = bindShutdownSignals(
			process,
			(...[, code]) => {
				deadline ??= setTimeout(() => process.exit(code), windows ? WINDOWS_SHUTDOWN_GRACE_MS : 2_000);
			},
			process.platform,
			ipcOnly,
		);
		let code: number;
		try {
			code = await main(argv, { stdout, ipcOnly });
		} finally {
			clearTimeout(deadline);
			closeSignals();
		}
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
