import { type ChildProcess, spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { PromptDisposition } from "../../core/index.ts";
import { requestChildShutdown, WINDOWS_SHUTDOWN_GRACE_MS } from "../../process/index.ts";
import { maxRpcResponseBytes } from "./encode.ts";
import { attachJsonlReader, maxRpcFrameBytes } from "./jsonl.ts";
import type {
	RpcCommand,
	RpcCommandType,
	RpcEvent,
	RpcExtensionError,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcOutput,
	RpcResponse,
	RpcResults,
} from "./protocol.ts";
import { parseOutput } from "./validate-output.ts";

export interface RpcClientOptions {
	/** Run this CLI module with Node. When omitted, use the notagent-lite entry point shipped with the client. */
	cliPath?: string;
	cwd?: string;
	env?: Record<string, string>;
	provider?: string;
	model?: string;
	args?: string[];
}

export interface ModelInfo {
	provider: string;
	id: string;
	contextWindow: number;
	reasoning: boolean;
}

export type RpcEventListener = (event: RpcEvent) => void;
type Notifications = RpcExtensionUIRequest | RpcExtensionError;
type Pending = {
	command: RpcCommandType;
	resolve: (response: RpcResponse) => void;
	reject: (error: Error) => void;
};

const maxPending = 32;
const reservedControlWrites = 8;
const maxStderrChars = 64 * 1024;

function isControl(type: RpcCommandType | "extension_ui_response"): boolean {
	return type === "extension_ui_response" || type === "abort" || type === "abort_bash" || type === "abort_retry";
}

function asError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

export class RpcClient {
	private readonly options: RpcClientOptions;
	private readonly events = new Set<RpcEventListener>();
	private readonly notifications = new Set<(event: Notifications) => void>();
	private readonly pending = new Map<string, Pending>();
	private readonly runWaiters = new Set<(error: Error) => void>();
	private child?: ChildProcess;
	private closed?: Promise<void>;
	private exitError?: Error;
	private stopping?: Promise<void>;
	private writeTail = Promise.resolve();
	private pendingWrites = 0;
	private requestId = 0;
	private stderr = "";

	constructor(options: RpcClientOptions = {}) {
		this.options = options;
	}

	async start(): Promise<void> {
		if (this.child || this.stopping) throw new Error("Client already started");
		const { cliPath, cwd, env, provider, model, args } = this.options;
		const argv = ["--mode", "rpc"];
		if (provider) argv.push("--provider", provider);
		if (model) argv.push("--model", model);
		argv.push(...(args ?? []));
		const entry =
			cliPath ??
			fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../../cli.ts" : "../../cli.js", import.meta.url));
		const child = spawn(process.execPath, [entry, ...argv], {
			cwd,
			env: { ...process.env, ...env },
			stdio: process.platform === "win32" ? ["pipe", "pipe", "pipe", "ipc"] : ["pipe", "pipe", "pipe"],
		});
		const { stdin, stdout, stderr } = child;
		if (!stdin || !stdout || !stderr) {
			child.kill();
			throw new Error("Missing RPC child process streams");
		}
		this.child = child;
		this.stderr = "";
		this.exitError = undefined;
		const spawned = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		this.closed = closed.promise;
		stderr.setEncoding("utf8");
		stderr.on("data", (data: string) => {
			this.stderr = (this.stderr + data).slice(-maxStderrChars);
		});
		const detach = attachJsonlReader(
			stdout,
			{
				line: (line) => {
					try {
						this.receive(parseOutput(line));
					} catch (error) {
						this.fail(asError(error));
					}
				},
				oversized: () => this.fail(new Error("Oversized RPC output frame")),
				end: () => undefined,
				error: (error) => this.fail(error),
			},
			maxRpcResponseBytes,
		);
		stdin.on("error", (error) => this.fail(error));
		stderr.on("error", (error) => this.fail(error));
		child.once("spawn", () => spawned.resolve());
		child.on("error", (error) => {
			spawned.reject(error);
			this.fail(error);
		});
		child.once("close", (code, signal) => {
			detach();
			this.fail(new Error(`RPC process exited (code=${code} signal=${signal}). Stderr: ${this.stderr}`));
			this.child = undefined;
			closed.resolve();
		});
		try {
			await spawned.promise;
		} catch (error) {
			await closed.promise;
			throw error;
		}
	}

	async stop(): Promise<void> {
		if (this.stopping) return this.stopping;
		const child = this.child;
		const closed = this.closed;
		if (!child || !closed) return;
		this.stopping = (async () => {
			void this.writeTail.then(() => child.stdin?.end());
			if (await Promise.race([closed.then(() => true), delay(2_000, false, { ref: false })])) return;
			requestChildShutdown(child, "SIGTERM");
			const interruptGrace = process.platform === "win32" ? WINDOWS_SHUTDOWN_GRACE_MS + 2_500 : 2_500;
			if (await Promise.race([closed.then(() => true), delay(interruptGrace, false, { ref: false })])) return;
			child.kill("SIGKILL");
			await closed;
		})();
		try {
			await this.stopping;
		} finally {
			this.stopping = undefined;
		}
	}

	onEvent(listener: RpcEventListener): () => void {
		this.events.add(listener);
		return () => this.events.delete(listener);
	}

	onExtensionEvent(listener: (event: Notifications) => void): () => void {
		this.notifications.add(listener);
		return () => this.notifications.delete(listener);
	}

	replyToUi(response: RpcExtensionUIResponse): Promise<void> {
		return this.write(response);
	}

	getStderr(): string {
		return this.stderr;
	}

	private receive(record: RpcOutput): void {
		if (this.exitError) return;
		if (record.type === "response") {
			const pending = record.id === undefined ? undefined : this.pending.get(record.id);
			if (!pending) return;
			if (pending.command !== record.command)
				throw new Error(`RPC response for ${record.command} does not match ${pending.command}`);
			pending.resolve(record);
		} else if (record.type === "extension_ui_request" || record.type === "extension_error") {
			this.notify(this.notifications, record);
		} else {
			this.notify(this.events, record);
		}
	}

	private notify<Event>(listeners: Set<(event: Event) => void>, event: Event): void {
		for (const listener of [...listeners]) {
			try {
				listener(event);
			} catch (error) {
				process.stderr.write(`RPC listener: ${asError(error).message}\n`);
			}
		}
	}

	private fail(error: Error): void {
		this.exitError ??= error;
		for (const pending of this.pending.values()) pending.reject(error);
		for (const reject of this.runWaiters) reject(error);
	}

	private async write(record: RpcCommand | RpcExtensionUIResponse): Promise<void> {
		const child = this.child;
		if (this.exitError) throw this.exitError;
		const stdin = child?.stdin;
		if (!child || !stdin || this.stopping) throw new Error("RPC client is not accepting requests");
		if (this.pendingWrites >= maxPending + (isControl(record.type) ? reservedControlWrites : 0)) {
			throw new Error("Too many queued RPC writes");
		}
		const frame = `${JSON.stringify(record)}\n`;
		if (Buffer.byteLength(frame) - 1 > maxRpcFrameBytes) throw new Error("RPC frame exceeds the size limit");
		this.pendingWrites++;
		const written = this.writeTail.then(
			() =>
				new Promise<void>((resolve, reject) => {
					if (child !== this.child || this.exitError) return reject(this.exitError ?? new Error("RPC process closed"));
					stdin.write(frame, (error) => (error ? reject(error) : resolve()));
				}),
		);
		this.writeTail = written.then(
			() => {
				this.pendingWrites--;
			},
			() => {
				this.pendingWrites--;
			},
		);
		await written;
	}

	private async send<const Command extends RpcCommand>(command: Command): Promise<RpcResults[Command["type"]]> {
		if (this.pending.size >= maxPending + (isControl(command.type) ? reservedControlWrites : 0)) {
			throw new Error("Too many pending RPC commands");
		}
		const id = `req_${++this.requestId}`;
		const { promise, resolve, reject } = Promise.withResolvers<RpcResponse>();
		const timeout = setTimeout(
			() => reject(new Error(`Timeout waiting for ${command.type}. Stderr: ${this.stderr}`)),
			30_000,
		);
		this.pending.set(id, { command: command.type, resolve, reject });
		void this.write({ ...command, id }).catch(reject);
		try {
			const response = await promise;
			if (!response.success) throw new Error(response.error);
			// The pending request verifies the command discriminator before resolving.
			return response.data as RpcResults[Command["type"]];
		} finally {
			clearTimeout(timeout);
			this.pending.delete(id);
		}
	}

	async prompt(
		message: string,
		images?: ImageContent[],
		streamingBehavior?: "steer" | "followUp",
	): Promise<PromptDisposition> {
		return (await this.send({ type: "prompt", message, images, streamingBehavior })).disposition;
	}
	async steer(message: string, images?: ImageContent[]) {
		return (await this.send({ type: "steer", message, images })).disposition;
	}
	async followUp(message: string, images?: ImageContent[]) {
		return (await this.send({ type: "follow_up", message, images })).disposition;
	}
	abort(): Promise<void> {
		return this.send({ type: "abort" });
	}
	clearQueue() {
		return this.send({ type: "clear_queue" });
	}
	newSession(parentSession?: string) {
		return this.send({ type: "new_session", parentSession });
	}
	getState() {
		return this.send({ type: "get_state" });
	}
	setModel(provider: string, modelId: string) {
		return this.send({ type: "set_model", provider, modelId });
	}
	cycleModel() {
		return this.send({ type: "cycle_model" });
	}
	async getAvailableModels(): Promise<ModelInfo[]> {
		return (await this.send({ type: "get_available_models" })).models;
	}
	setThinkingLevel(level: ThinkingLevel): Promise<void> {
		return this.send({ type: "set_thinking_level", level });
	}
	cycleThinkingLevel() {
		return this.send({ type: "cycle_thinking_level" });
	}
	async getAvailableThinkingLevels() {
		return (await this.send({ type: "get_available_thinking_levels" })).levels;
	}
	setSteeringMode(mode: "all" | "one-at-a-time"): Promise<void> {
		return this.send({ type: "set_steering_mode", mode });
	}
	setFollowUpMode(mode: "all" | "one-at-a-time"): Promise<void> {
		return this.send({ type: "set_follow_up_mode", mode });
	}
	compact(customInstructions?: string) {
		return this.send({ type: "compact", customInstructions });
	}
	setAutoCompaction(enabled: boolean): Promise<void> {
		return this.send({ type: "set_auto_compaction", enabled });
	}
	setAutoRetry(enabled: boolean): Promise<void> {
		return this.send({ type: "set_auto_retry", enabled });
	}
	abortRetry(): Promise<void> {
		return this.send({ type: "abort_retry" });
	}
	bash(command: string, excludeFromContext?: boolean) {
		return this.send({ type: "bash", command, excludeFromContext });
	}
	abortBash(): Promise<void> {
		return this.send({ type: "abort_bash" });
	}
	getSessionStats() {
		return this.send({ type: "get_session_stats" });
	}
	exportHtml(outputPath?: string) {
		return this.send({ type: "export_html", outputPath });
	}
	switchSession(sessionPath: string) {
		return this.send({ type: "switch_session", sessionPath });
	}
	fork(entryId: string) {
		return this.send({ type: "fork", entryId });
	}
	clone() {
		return this.send({ type: "clone" });
	}
	async getForkMessages() {
		return (await this.send({ type: "get_fork_messages" })).messages;
	}
	getEntries(since?: string, limit?: number) {
		return this.send({ type: "get_entries", since, limit });
	}
	getTree() {
		return this.send({ type: "get_tree" });
	}
	async getLastAssistantText() {
		return (await this.send({ type: "get_last_assistant_text" })).text;
	}
	setSessionName(name: string): Promise<void> {
		return this.send({ type: "set_session_name", name });
	}
	async getMessages() {
		return (await this.send({ type: "get_messages" })).messages;
	}
	getMessagePage(offset = 0, limit = 100) {
		return this.send({ type: "get_messages", offset, limit });
	}
	async getCommands() {
		return (await this.send({ type: "get_commands" })).commands;
	}

	private observeRun(timeout: number, onEvent?: RpcEventListener) {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const unsubscribe = this.onEvent((event) => {
			onEvent?.(event);
			if (event.type === "agent_settled") resolve();
		});
		this.runWaiters.add(reject);
		if (this.exitError) reject(this.exitError);
		const timer = setTimeout(
			() => reject(new Error(`Timeout waiting for agent to settle. Stderr: ${this.stderr}`)),
			timeout,
		);
		const cleanup = () => {
			clearTimeout(timer);
			unsubscribe();
			this.runWaiters.delete(reject);
		};
		return {
			done: promise.finally(cleanup),
			cancel: () => {
				cleanup();
				resolve();
			},
		};
	}

	waitForIdle(timeout = 60_000): Promise<void> {
		return this.observeRun(timeout).done;
	}

	async collectEvents(timeout = 60_000): Promise<RpcEvent[]> {
		const events: RpcEvent[] = [];
		await this.observeRun(timeout, (event) => events.push(event)).done;
		return events;
	}

	async promptAndWait(message: string, images?: ImageContent[], timeout = 60_000): Promise<RpcEvent[]> {
		const events: RpcEvent[] = [];
		const run = this.observeRun(timeout, (event) => events.push(event));
		try {
			await Promise.all([
				this.prompt(message, images).then((disposition) => {
					if (disposition === "handled") run.cancel();
					return disposition;
				}),
				run.done,
			]);
			return events;
		} finally {
			run.cancel();
		}
	}
}
