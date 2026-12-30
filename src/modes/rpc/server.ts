import type { Readable, Writable } from "node:stream";
import { inspect } from "node:util";
import type { PromptDisposition, RuntimeEvent, SessionRuntime } from "../../core/index.ts";
import { bindShutdownSignals, type SignalSource, WINDOWS_SHUTDOWN_GRACE_MS } from "../../process/index.ts";
import { createOutputChannel, type OutputWriter } from "../output.ts";
import { createCommandHandler } from "./commands.ts";
import { encodeResponse, maxRpcResponseBytes } from "./encode.ts";
import { attachJsonlReader } from "./jsonl.ts";
import { parseRpcFrame, type RpcCommand, rpcError } from "./protocol.ts";
import { createRpcEventMapper } from "./session-data.ts";
import { createRpcUI } from "./ui.ts";

export interface RpcModeOptions {
	stdin?: Readable;
	stdout?: Writable;
	stderr?: Writable;
	/** A CLI host may acquire stdout before building the session and supply its writer here. */
	output?: OutputWriter;
	signals?: SignalSource;
	onSignalHandoff?: () => void;
	platform?: NodeJS.Platform;
	ipcOnly?: boolean;
	orderlyTimeoutMs?: number;
	reportError?: (error: unknown) => void;
}

const maxPendingCommands = 32;
const maxQueries = 4;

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
/** A diagnostic event as one line, as print mode reports it: `<source or path>: <message>`. */
function diagnosticText({ diagnostic }: Extract<RuntimeEvent, { diagnostic: unknown }>): string {
	const location = "source" in diagnostic ? diagnostic.source : "path" in diagnostic ? diagnostic.path : undefined;
	return location ? `${location}: ${diagnostic.message}` : diagnostic.message;
}

export async function runRpcMode(runtime: SessionRuntime, options: RpcModeOptions = {}): Promise<number> {
	const stderr = options.stderr ?? process.stderr;
	const report = options.reportError ?? ((error) => stderr.write(`RPC: ${errorMessage(error)}\n`));
	const channel = options.output ? undefined : createOutputChannel(options.stdout, stderr);
	const writer = options.output ?? channel;
	if (!writer) throw new Error("RPC output unavailable");
	const output = writer;

	const signals = options.signals ?? process;
	const windows = (options.platform ?? process.platform) === "win32";
	const closed = Promise.withResolvers<void>();
	const force = Promise.withResolvers<void>();
	const drainShutdown = new AbortController();
	const ui = createRpcUI(send);
	const dispatch = createCommandHandler(runtime);
	const queries: Work[] = [];
	const mutations: Work[] = [];
	const runs = new Set<Promise<void>>();
	const inFlight = new Set<string | undefined>();
	const abortReplies: Cancellation[] = [];
	let mutationActive: Work | undefined;
	let queryCount = 0;
	let blockedResponses = 0;
	let responseTail = Promise.resolve();
	let ready = false;
	let stopping = false;
	let flushingOutput = false;
	let shutdownRequested = false;
	let interrupted = false;
	let signalsReceived = 0;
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

	function respond(command: RpcCommand, record: object): void {
		if (!writing || failed) return;
		const maximum = Math.min(output.maxPendingBytes ?? maxRpcResponseBytes, maxRpcResponseBytes);
		const available = () => Math.min(output.availableBytes?.() ?? maximum, maximum);
		const oversized = () =>
			`${JSON.stringify(
				rpcError(command.type, "RPC response exceeds the size limit; request a smaller page", command.id),
			)}\n`;
		const publish = async (frame: string) => {
			await output.write(frame);
			inFlight.delete(command.id);
		};
		if (!blockedResponses) {
			const capacity = available();
			const frame = encodeResponse(record, capacity);
			if (frame !== undefined || capacity === maximum) {
				void publish(frame ?? oversized()).catch(fail);
				return;
			}
		}
		// Keep bounded response work behind the writer instead of admitting bytes
		// that would permanently fail an otherwise healthy connection.
		if (blockedResponses >= maxPendingCommands) {
			fail(new Error("Too many blocked RPC responses"));
			return;
		}
		blockedResponses++;
		responseTail = responseTail
			.then(async () => {
				if (!writing || failed) return;
				await output.drain();
				if (!writing || failed) return;
				await publish(encodeResponse(record, available()) ?? oversized());
			})
			.catch(fail)
			.finally(() => {
				blockedResponses--;
				checkFinished();
			});
	}

	function success(command: RpcCommand, data?: unknown): void {
		respond(command, { id: command.id, type: "response", command: command.type, success: true, data });
	}

	function failure(command: RpcCommand, error: unknown): void {
		respond(command, rpcError(command.type, errorMessage(error), command.id));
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

	function forceShutdown(): void {
		drainShutdown.abort(new Error("RPC shutdown interrupted the output drain"));
		force.resolve();
	}

	function armTimeout(ms: number): void {
		clearTimeout(timer);
		timer = setTimeout(() => {
			if (!interrupted) {
				report(new Error("Timed out waiting for RPC work to finish"));
				interrupt(1);
			} else {
				forceShutdown();
			}
		}, ms);
	}

	function stop(): void {
		if (stopping) return;
		stopping = true;
		detachInput?.();
		ui.close();
		armTimeout(options.orderlyTimeoutMs ?? 30_000);
		checkFinished();
	}

	function interrupt(code: number): void {
		if (interrupted) {
			if (code >= 128 && exitCode >= 128) forceShutdown();
			else if (code >= 128) exitCode = code;
			return;
		}
		if (code) exitCode = code;
		interrupted = true;
		stop();
		for (const command of [...mutations.splice(0), ...queries.splice(0)])
			failure(command, "RPC server is shutting down");
		void runtime.abort().catch(report);
		armTimeout(windows ? WINDOWS_SHUTDOWN_GRACE_MS : 2_000);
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
		// Reads see the state committed at dispatch. ID-bearing reads may
		// overtake mutations waiting on runtime work or an extension dialog.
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
		mutationActive = mutation;
		void execute(mutation).then(() => {
			mutationActive = undefined;
			pump();
			checkFinished();
		}, fail);
	}

	function cancel(command: Cancellation): void {
		const targets =
			command.type === "abort_bash"
				? ["bash"]
				: command.type === "abort"
					? ["prompt", "steer", "follow_up", "compact"]
					: [];
		for (let index = mutations.length - 1; index >= 0; index--) {
			const queued = mutations[index];
			if (!queued || !targets.includes(queued.type)) continue;
			mutations.splice(index, 1);
			failure(queued, `Cancelled by ${command.type} before execution`);
		}
		if (!ready) {
			success(command);
			return;
		}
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
		if (record.type === "response") {
			send(
				record.id !== undefined && inFlight.has(record.id)
					? rpcError("parse", "RPC request ID is already in use")
					: record,
			);
			return;
		}
		if (record.type === "extension_ui_response") {
			ui.reply(record);
			return;
		}
		if (inFlight.has(record.id)) {
			send(
				rpcError(
					"parse",
					record.id === undefined
						? "Concurrent RPC requests must have unique IDs"
						: `RPC request ID is already in use: ${record.id}`,
				),
			);
			return;
		}
		const identifiedCancellation =
			record.id !== undefined && ["abort", "abort_bash", "abort_retry"].includes(record.type);
		if (!identifiedCancellation && ((record.id === undefined && inFlight.size) || inFlight.has(undefined))) {
			send(rpcError("parse", "Concurrent RPC requests must have unique IDs", record.id));
			return;
		}
		inFlight.add(record.id);
		switch (record.type) {
			case "abort":
			case "abort_bash":
			case "abort_retry":
				cancel(record);
				return;
			default:
				if (
					mutations.length + queries.length + runs.size + Number(!!mutationActive) + queryCount >=
					maxPendingCommands
				) {
					failure(record, "RPC server is busy");
					return;
				}
				(isQuery(record) ? queries : mutations).push(record);
				pump();
		}
	}

	const closeSignals = bindShutdownSignals(
		signals,
		(...[, code]) => {
			signalsReceived++;
			// An isolated Windows worker treats an explicit interrupt during EOF drain as shutdown.
			if (!(windows && options.ipcOnly) && stopping && !flushingOutput && !interrupted && signalsReceived === 1) return;
			interrupt(code);
			if (signalsReceived >= 2) forceShutdown();
		},
		options.platform,
		options.ipcOnly,
	);
	const wireEvent = createRpcEventMapper(runtime);
	const unsubscribe = runtime.subscribe((event) => {
		try {
			const record = wireEvent(event);
			if (record) send(record);
			else if (event.type === "observer_error") report(event.error);
			else if (event.type === "billing_changed" && event.warning) report(event.warning);
			else if (event.type === "hook_message") report(event.label ? `${event.label}: ${event.message}` : event.message);
			else if ("diagnostic" in event) report(diagnosticText(event));
			else if (event.type === "session_recovered") {
				report(
					`Recovered session journal at line ${event.recovery.line} (${event.recovery.bytesRemoved} bytes removed).` +
						(event.recovery.backupPath ? ` Original saved to ${event.recovery.backupPath}` : ""),
				);
			}
			if (event.type === "agent_settled") checkFinished();
		} catch (error) {
			fail(error);
		}
	});

	try {
		options.onSignalHandoff?.();
		detachInput = attachJsonlReader(options.stdin ?? process.stdin, {
			line: onLine,
			oversized: () => send(rpcError("parse", "RPC frame exceeds the size limit")),
			invalidUtf8: () => send(rpcError("parse", "RPC frame contains invalid UTF-8")),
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
		flushingOutput = true;
		// EOF bounds command completion and disposal. The reader controls the pace of the remaining output.
		if (!interrupted) clearTimeout(timer);
		try {
			await Promise.race([responseTail, force.promise]);
			writing = false;
			if (channel) await channel.close(drainShutdown.signal);
			else await output.drain(drainShutdown.signal);
		} catch (error) {
			if (!failed) report(error);
			exitCode ||= 1;
		} finally {
			closeSignals();
			clearTimeout(timer);
		}
	}
	return exitCode;
}
