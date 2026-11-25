import { spawn } from "node:child_process";
import { win32 } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

interface SpawnedProcess {
	readonly pid?: number;
	readonly stdin: Writable | null;
	readonly stdout: Readable | null;
	readonly stderr: Readable | null;
	once(event: "spawn", listener: () => void): void;
	once(event: "error", listener: (error: Error) => void): void;
	once(event: "exit" | "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
	kill(): void;
	unref(): void;
}

export type SpawnProcess = (
	command: string,
	args: readonly string[],
	options: {
		cwd?: string;
		env?: NodeJS.ProcessEnv;
		detached?: boolean;
		windowsHide: boolean;
		windowsVerbatimArguments?: boolean;
		stdio: "ignore" | ["ignore" | "pipe", "pipe", "pipe"];
	},
) => SpawnedProcess;

export interface ProcessHost {
	platform: NodeJS.Platform;
	env: NodeJS.ProcessEnv;
	spawn: SpawnProcess;
	kill?: typeof process.kill;
}

export const processHost: ProcessHost = {
	platform: process.platform,
	env: process.env,
	spawn: (command, args, options) => spawn(command, args, options),
};

function signalProcess(pid: number, signal: NodeJS.Signals | 0, kill: typeof process.kill): boolean {
	try {
		kill(pid, signal);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
		throw error;
	}
}

export async function terminateTree(pid: number, host: ProcessHost): Promise<"gone" | "terminated" | "unknown"> {
	const kill = host.kill ?? process.kill;
	if (host.platform !== "win32") {
		if (!signalProcess(-pid, "SIGTERM", kill)) return "gone";
		await delay(150);
		signalProcess(-pid, "SIGKILL", kill);
		return "terminated";
	}

	const systemRoot = Object.entries(host.env).find(([key]) => key.toLowerCase() === "systemroot")?.[1];
	const taskkill = win32.join(systemRoot || "C:\\Windows", "System32", "taskkill.exe");
	try {
		await new Promise<void>((resolve, reject) => {
			const child = host.spawn(taskkill, ["/T", "/F", "/PID", String(pid)], {
				windowsHide: true,
				stdio: "ignore",
			});
			const deadline = setTimeout(() => {
				const message = `taskkill did not settle for PID ${pid}`;
				try {
					child.unref();
					child.kill();
					reject(new Error(message));
				} catch (error) {
					reject(new Error(message, { cause: error }));
				}
			}, 5000);
			child.once("error", (error) => {
				clearTimeout(deadline);
				reject(error);
			});
			child.once("exit", (code, signal) => {
				clearTimeout(deadline);
				if (code === 0) resolve();
				else reject(new Error(`taskkill failed for PID ${pid} (exit ${code ?? signal})`));
			});
		});
		return "terminated";
	} catch (error) {
		// The root can exit before its JavaScript exit event is delivered.
		try {
			if (!signalProcess(pid, 0, kill)) return "unknown";
		} catch (probeError) {
			throw new AggregateError([error, probeError], error instanceof Error ? error.message : String(error));
		}
		throw error;
	}
}
