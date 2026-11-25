import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "./args.ts";
import { main, resolveMode } from "./main.ts";

const outputDescriptor = 3;
const workerMarker = "BPI_INTERNAL_OUTPUT_WORKER";
const signalCodes = { SIGINT: 130, SIGHUP: 129, SIGTERM: 143 } as const;

type CliSignal = keyof typeof signalCodes;

async function isolateStdout(entryUrl: string, argv: readonly string[]): Promise<number> {
	// Extensions and their children inherit fd 1. The CLI writer alone uses the
	// inherited protocol descriptor, so native writes and inherited stdio are safe.
	const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(entryUrl), ...argv], {
		env: { ...process.env, [workerMarker]: "1" },
		stdio: ["inherit", process.stderr, "inherit", process.stdout],
	});
	const handlers = (Object.keys(signalCodes) as CliSignal[]).map((signal) => {
		const forward = () => child.kill(signal);
		process.on(signal, forward);
		return { signal, forward };
	});
	try {
		return await new Promise<number>((resolve, reject) => {
			child.once("error", reject);
			child.once("exit", (code, signal) => {
				const signalCode = signal ? Object.entries(signalCodes).find(([name]) => name === signal)?.[1] : undefined;
				resolve(code ?? signalCode ?? 1);
			});
		});
	} finally {
		for (const { signal, forward } of handlers) process.off(signal, forward);
	}
}

export async function runEntry(entryUrl: string, argv: readonly string[]): Promise<number> {
	if (process.env[workerMarker] === "1") {
		delete process.env[workerMarker];
		const stdout = createWriteStream("", { fd: outputDescriptor, autoClose: false });
		const code = await main(argv, { stdout });
		process.exit(code);
	}
	const args = parseArgs(argv);
	if (args.version || args.help || args.diagnostics.length) return main(argv);
	const mode = resolveMode(args, process.stdin.isTTY, process.stdout.isTTY);
	return mode === "interactive" && args.listModels === undefined ? main(argv) : isolateStdout(entryUrl, argv);
}
