import type { Readable, Writable } from "node:stream";
import { inspect } from "node:util";
import type { PromptDisposition, SessionRuntime } from "../../core/index.ts";
import { createOutputChannel, type OutputWriter } from "../output.ts";
import { createCommandHandler } from "./commands.ts";
import { attachJsonlReader } from "./jsonl.ts";
import { parseRpcFrame, type RpcCommand, rpcError } from "./protocol.ts";
import { wireEvent } from "./session-data.ts";
import { createRpcUI } from "./ui.ts";

type RpcSignal = "SIGTERM" | "SIGHUP" | "SIGINT";

export interface RpcModeOptions {
	stdin?: Readable;
	stdout?: Writable;
	stderr?: Writable;
	/** A CLI host may acquire stdout before building the session and supply its writer here. */
	output?: OutputWriter;
	signals?: {
		on(event: RpcSignal, listener: () => void): unknown;
		off(event: RpcSignal, listener: () => void): unknown;
	};
	reportError?: (error: unknown) => void;
}

const maxPendingCommands = 32;
const maxQueries = 4;
const terminationTimeoutMs = 2_000;
const orderlyTimeoutMs = 30_000;

function errorMessage(error: unknown): string {
	return error instanceof Error
		? error.message
		: typeof error === "string"
			? error
			: inspect(error, { depth: 2, maxArrayLength: 10, maxStringLength: 500 });
}

type QueryType = Extract<RpcCommand["type"], `get_${string}`> | "export_html";

function isQuery(command: RpcCommand): command is Extract<RpcCommand, { type: QueryType }> {
	return command.type.startsWith("get_") || command.type === "export_html";
}

type Cancellation = Extract<RpcCommand, { type: "abort" | "abort_bash" | "abort_retry" }>;
type Work = Exclude<RpcCommand, Cancellation>;

/** Takes ownership of an uninitialized runtime. The process host owns the resulting exit status. */
export async function runRpcMode(runtime: SessionRuntime, options: RpcModeOptions = {}): Promise<number> {
	const stderr = options.stderr ?? process.stderr;
	const report = options.reportError ?? ((error) => stderr.write(`RPC: ${errorMessage(error)}\n`));
	const channel = options.output ? undefined : createOutputChannel(options.stdout, stderr);
	const writer = options.output ?? channel;
	if (!writer) throw new Error("RPC output unavailable");
	const output = writer;

	const signals = options.signals ?? process;
	const closed = Promise.withResolvers<void>();
	const force = Promise.withResolvers<void>();
	const shutdown = new AbortController();
	const ui = createRpcUI(send);
	const dispatch = createCommandHandler(runtime, shutdown.signal);
	const queries: Work[] = [];
	const mutations: Work[] = [];
	const runs = new Set<Promise<void>>();
	const abortReplies: Cancellation[] = [];
	let mutationActive = false;
	let queryCount = 0;
	let ready = false;
	let stopping = false;
	let shutdownRequested = false;
	let interrupted = false;
	let writing = true;
	let failed = false;
	let exitCode = 0;
	let timer: NodeJS.Timeout | undefined;
	let detachInput: (() => void) | undefined;

	function send(record: object): void {
		if (!writing || failed) return;
		try {
			void output.write(`${JSON.stringify(record)}\n`).catch(fail);
		} catch (error) {
			fail(error);
		}
	}

	function success(command: RpcCommand, data?: unknown): void {
		send({ id: command.id, type: "response", command: command.type, success: true, data });
	}

	function failure(command: RpcCommand, error: unknown): void {
		send(rpcError(command.type, errorMessage(error), command.id));
	}

	function checkFinished(): void {
		if (
			!ready ||
			mutations.length ||
			queries.length ||
			mutationActive ||
			queryCount ||
			runs.size ||
			abortReplies.length
		) {
			return;
		}
		if (!stopping && shutdownRequested && runtime.isIdle && !runtime.isBashRunning) stop();
		if (stopping) closed.resolve();
	}

	function requestShutdown(): void {
		shutdownRequested = true;
		checkFinished();
	}

	function armTimeout(ms: number): void {
		clearTimeout(timer);
		timer = setTimeout(() => {
			if (!interrupted) {
				report(new Error("Timed out waiting for RPC work to finish"));
				interrupt(0);
			} else {
				force.resolve();
			}
		}, ms);
	}

	function stop(): void {
		if (stopping) return;
		stopping = true;
		detachInput?.();
		ui.close();
		armTimeout(orderlyTimeoutMs);
		checkFinished();
	}

	function interrupt(code: number): void {
		if (interrupted) {
			if (code >= 128 && exitCode >= 128) force.resolve();
			else if (code >= 128) exitCode = code;
			return;
		}
		if (code) exitCode = code;
		interrupted = true;
		stop();
		shutdown.abort();
		for (const command of [...mutations.splice(0), ...queries.splice(0)])
			failure(command, "RPC server is shutting down");
		void runtime.abort().catch(report);
		armTimeout(terminationTimeoutMs);
		checkFinished();
	}

	function fail(error: unknown): void {
		if (failed) return;
		failed = true;
		report(error);
		interrupt(exitCode || 1);
	}

	async function prompt(command: Extract<RpcCommand, { type: "prompt" }>): Promise<void> {
		const preflight = Promise.withResolvers<PromptDisposition>();
		let acknowledged = false;
		const run = runtime
			.prompt(command.message, {
				source: "rpc",
				images: command.images,
				streamingBehavior: command.streamingBehavior,
				preflightResult: (disposition) => {
					acknowledged = true;
					preflight.resolve(disposition);
				},
			})
			.then(
				() => {
					if (!acknowledged) preflight.reject(new Error("Prompt was cancelled before acceptance"));
				},
				(error: unknown) => {
					if (!acknowledged) preflight.reject(error);
				},
			);
		runs.add(run);
		void run.then(() => {
			runs.delete(run);
			checkFinished();
		});
		success(command, { disposition: await preflight.promise });
	}

	async function execute(command: Work): Promise<void> {
		try {
			if (command.type === "prompt") await prompt(command);
			else success(command, await dispatch(command.type, command));
		} catch (error) {
			failure(command, error);
		}
	}

	function pump(): void {
		if (!ready || interrupted) return;
		// Reads can finish while a mutation waits for the runtime or an extension dialog.
		while (queryCount < maxQueries && queries.length) {
			const query = queries.shift();
			if (!query) break;
			queryCount++;
			void execute(query).then(() => {
				queryCount--;
				pump();
				checkFinished();
			}, fail);
		}
		if (mutationActive || abortReplies.length) return;
		const mutation = mutations.shift();
		if (!mutation) return;
		mutationActive = true;
		void execute(mutation).then(() => {
			mutationActive = false;
			pump();
			checkFinished();
		}, fail);
	}

	function cancel(command: Cancellation): void {
		try {
			if (command.type === "abort_bash") runtime.abortBash();
			else if (command.type === "abort_retry") runtime.abortRetry();
			else {
				ui.cancelAll();
				if (abortReplies.length >= maxPendingCommands) {
					failure(command, "Too many pending RPC abort acknowledgements");
					return;
				}
				abortReplies.push(command);
				if (abortReplies.length === 1) {
					const settle = (result: (request: Cancellation) => void) => {
						for (const request of abortReplies.splice(0)) result(request);
						pump();
						checkFinished();
					};
					void runtime
						.abort()
						.then(
							() => settle(success),
							(error: unknown) => settle((request) => failure(request, error)),
						)
						.catch(fail);
				}
				return;
			}
			success(command);
		} catch (error) {
			failure(command, error);
		}
	}

	function onLine(line: string): void {
		const record = parseRpcFrame(line);
		switch (record.type) {
			case "response":
				send(record);
				return;
			case "extension_ui_response":
				ui.reply(record);
				return;
			case "abort":
			case "abort_bash":
			case "abort_retry":
				cancel(record);
				return;
			default:
				if (mutations.length + queries.length + runs.size + Number(mutationActive) + queryCount >= maxPendingCommands) {
					failure(record, "RPC server is busy");
					return;
				}
				(isQuery(record) ? queries : mutations).push(record);
				pump();
		}
	}

	const onTerm = () => interrupt(143);
	const onHup = () => interrupt(129);
	const onInt = () => interrupt(130);
	signals.on("SIGTERM", onTerm);
	signals.on("SIGHUP", onHup);
	signals.on("SIGINT", onInt);
	const unsubscribe = runtime.subscribe((event) => {
		try {
			const record = wireEvent(event);
			if (record) send(record);
			else if (event.type === "observer_error") report(event.error);
			else if ("diagnostic" in event) report(event.diagnostic);
			else if (event.type === "session_recovered") {
				report(
					`Recovered session journal at line ${event.recovery.line} (${event.recovery.bytesRemoved} bytes removed).`,
				);
			}
			if (event.type === "agent_settled") checkFinished();
		} catch (error) {
			fail(error);
		}
	});

	try {
		detachInput = attachJsonlReader(options.stdin ?? process.stdin, {
			line: onLine,
			oversized: () => send(rpcError("parse", "RPC frame exceeds the size limit")),
			end: stop,
			error: fail,
		});
		runtime.bindExtensions({ mode: "rpc", uiContext: ui.ui, shutdownHandler: requestShutdown });
		const startup = runtime.initialize().then(
			() => {
				ready = true;
				pump();
				checkFinished();
			},
			(error: unknown) => {
				ready = true;
				fail(error);
				checkFinished();
			},
		);
		await Promise.race([closed.promise, force.promise]);
		const disposal = startup
			.then(async () => {
				if (!interrupted) await runtime.waitForIdle();
				await runtime.dispose();
			})
			.catch((error: unknown) => {
				report(error);
				exitCode ||= 1;
			});
		await Promise.race([disposal, force.promise]);
	} catch (error) {
		fail(error);
		await Promise.race([runtime.dispose().catch(report), force.promise]);
	} finally {
		detachInput?.();
		ui.close();
		unsubscribe();
		writing = false;
		clearTimeout(timer);
		try {
			if (channel) await channel.close();
			else await output.drain();
		} catch (error) {
			if (!failed) report(error);
			exitCode ||= 1;
		} finally {
			signals.off("SIGTERM", onTerm);
			signals.off("SIGHUP", onHup);
			signals.off("SIGINT", onInt);
			clearTimeout(timer);
		}
	}
	return exitCode;
}
