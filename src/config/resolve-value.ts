import { addAbortListener } from "node:events";
import { execFileCaptured } from "../process/index.ts";

export interface ConfigValueOptions {
	cwd: string;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
}

export class ConfigValueResolver {
	private readonly options: ConfigValueOptions;
	private readonly commands = new Map<string, Promise<string | undefined>>();

	constructor(options: ConfigValueOptions) {
		this.options = { ...options };
	}

	invalidate(config?: string): void {
		if (config === undefined) this.commands.clear();
		else this.commands.delete(config);
	}

	async resolve(config: string, signal?: AbortSignal, envOverrides?: NodeJS.ProcessEnv): Promise<string | undefined> {
		signal?.throwIfAborted();
		if (!config.startsWith("!")) return this.resolveTemplate(config, envOverrides);

		let pending = this.commands.get(config);
		if (!pending) {
			pending = this.runCommand(config.slice(1));
			this.commands.set(config, pending);
			const evict = () => {
				if (this.commands.get(config) === pending) this.commands.delete(config);
			};
			void pending.then((value) => {
				if (value === undefined) evict();
			}, evict);
		}
		if (!signal) return pending;
		return new Promise((resolve, reject) => {
			const listener = addAbortListener(signal, () => reject(signal.reason));
			void pending.then(
				(value) => {
					listener[Symbol.dispose]();
					resolve(value);
				},
				(error) => {
					listener[Symbol.dispose]();
					reject(error);
				},
			);
		});
	}

	private resolveTemplate(config: string, overrides?: NodeJS.ProcessEnv): string | undefined {
		const env = this.options.env ?? process.env;
		let missing = false;
		const value = config.replace(
			/\$([$!])|\$\{([^}]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
			(match, escaped: string | undefined, braced: string | undefined, bare: string | undefined) => {
				if (escaped !== undefined) return escaped;
				const name = braced ?? bare;
				if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return match;
				const override = overrides && Object.hasOwn(overrides, name) ? overrides[name] : undefined;
				const result = override || (Object.hasOwn(env, name) ? env[name] : undefined);
				if (!result) missing = true;
				return result ?? "";
			},
		);
		return missing ? undefined : value;
	}

	private async runCommand(command: string): Promise<string | undefined> {
		const windows = process.platform === "win32";
		const shell = windows ? "powershell.exe" : "/bin/sh";
		const args = windows ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command] : ["-c", command];
		const { cwd, env, timeoutMs = 10_000 } = this.options;
		const result = await execFileCaptured(shell, args, { cwd, env, timeoutMs, maxBytes: 64 * 1024 });
		if (result.outcome.kind !== "exited" || result.outcome.code !== 0 || result.truncated) return undefined;
		return result.stdout.trim() || undefined;
	}
}
