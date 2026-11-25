import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { execFileCaptured } from "../process/index.ts";

export interface ConfigValueOptions {
	cwd: string;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
}

const COMMAND_CACHE_SIZE = 64;

export class ConfigValueResolver {
	private readonly options: ConfigValueOptions;
	private readonly commands = new Map<string, { config: string; pending: Promise<string | undefined> }>();

	constructor(options: ConfigValueOptions) {
		this.options = { ...options };
	}

	invalidate(config?: string): void {
		if (config === undefined) this.commands.clear();
		else for (const [key, entry] of this.commands) if (entry.config === config) this.commands.delete(key);
	}

	async resolve(
		config: string,
		signal?: AbortSignal,
		envOverrides?: NodeJS.ProcessEnv,
		lookup?: (name: string) => Promise<string | undefined>,
	): Promise<string | undefined> {
		signal?.throwIfAborted();
		const env = { ...(this.options.env ?? process.env), ...envOverrides };
		if (!config.startsWith("!")) {
			return this.resolveTemplate(config, async (name) =>
				envOverrides && Object.hasOwn(envOverrides, name)
					? envOverrides[name]
					: lookup
						? lookup(name)
						: Object.hasOwn(env, name)
							? env[name]
							: undefined,
			);
		}

		const key = createHash("sha256")
			.update(JSON.stringify([config, Object.entries(env).sort()]))
			.digest("hex");
		let entry = this.commands.get(key);
		if (!entry) {
			const pending = this.runCommand(config.slice(1), env);
			entry = { config, pending };
			const evict = () => {
				if (this.commands.get(key)?.pending === pending) this.commands.delete(key);
			};
			void pending.then((value) => {
				if (value === undefined) evict();
			}, evict);
			if (this.commands.size >= COMMAND_CACHE_SIZE) {
				const oldest = this.commands.keys().next().value;
				if (oldest !== undefined) this.commands.delete(oldest);
			}
		}
		this.commands.delete(key);
		this.commands.set(key, entry);
		if (!signal) return entry.pending;
		return new Promise((resolve, reject) => {
			const listener = addAbortListener(signal, () => reject(signal.reason));
			void entry.pending.then(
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

	private async resolveTemplate(
		config: string,
		lookup: (name: string) => Promise<string | undefined>,
	): Promise<string | undefined> {
		let resolved = "";
		let end = 0;
		for (const match of config.matchAll(/\$([$!])|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g)) {
			const name = match[2] ?? match[3];
			const replacement = name ? await lookup(name) : match[1];
			if (!replacement) return undefined;
			resolved += config.slice(end, match.index) + replacement;
			end = match.index + match[0].length;
		}
		return resolved + config.slice(end);
	}

	private async runCommand(command: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
		const windows = process.platform === "win32";
		const shell = windows ? "powershell.exe" : "/bin/sh";
		const args = windows ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command] : ["-c", command];
		const { cwd, timeoutMs = 10_000 } = this.options;
		const result = await execFileCaptured(shell, args, {
			cwd,
			env,
			timeoutMs,
			maxBytes: 64 * 1024,
			afterDrain: "terminate",
		});
		const { outcome } = result;
		if (outcome.kind !== "exited" || outcome.code !== 0 || !outcome.drained || result.truncated) {
			const reason = result.truncated
				? "output limit exceeded"
				: outcome.kind === "exited"
					? outcome.drained
						? `exit ${outcome.code}`
						: "child pipes remained open"
					: outcome.kind;
			throw new Error(`Configured credential helper failed (${reason})`);
		}
		return result.stdout.trim() || undefined;
	}
}
