import { spawn } from "node:child_process";
import { win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export interface ProcessHost {
	platform: NodeJS.Platform;
	env: NodeJS.ProcessEnv;
	spawn: typeof spawn;
}

export const processHost: ProcessHost = {
	platform: process.platform,
	env: process.env,
	spawn,
};

function signalGroup(pid: number, signal: NodeJS.Signals): boolean {
	try {
		process.kill(-pid, signal);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
		throw error;
	}
}

export async function terminateTree(pid: number, host: ProcessHost): Promise<void> {
	if (host.platform !== "win32") {
		if (!signalGroup(pid, "SIGTERM")) return;
		await delay(150);
		signalGroup(pid, "SIGKILL");
		return;
	}

	const systemRoot = Object.entries(host.env).find(([key]) => key.toLowerCase() === "systemroot")?.[1];
	const taskkill = win32.join(systemRoot || "C:\\Windows", "System32", "taskkill.exe");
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
}
