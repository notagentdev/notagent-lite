import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { InitialMessages } from "../cli/initial-message.ts";
import type { SessionRuntime } from "../core/index.ts";
import type { OutputWriter } from "./output.ts";

export interface OneShotOptions extends InitialMessages {
	output: OutputWriter;
	signal?: AbortSignal;
	reportError: (message: string) => void;
}

export async function runInitialPrompts(
	runtime: SessionRuntime,
	{ initialMessage, initialImages, messages, signal, reportError }: OneShotOptions,
): Promise<{ last?: AssistantMessage; aborted: boolean; exitCode: number }> {
	let aborted = false;
	let exitCode = 0;
	let last: AssistantMessage | undefined;
	let current: AssistantMessage | undefined;
	const unsubscribe = runtime.subscribe((event) => {
		if (event.type === "message_end" && event.message.role === "assistant") {
			current = event.message;
			last = event.message;
		}
		if (event.type === "agent_settled") aborted = event.aborted;
	});
	const run = async (message: string, images?: InitialMessages["initialImages"]) => {
		signal?.throwIfAborted();
		current = undefined;
		aborted = false;
		let failed = false;
		let failure: unknown;
		try {
			await runtime.prompt(message, { images });
			await runtime.waitForIdle();
		} catch (error) {
			signal?.throwIfAborted();
			failed = true;
			failure = error;
		}
		const status = terminalOutcome({ last: current, aborted }, reportError);
		if (failed && !status) reportError(failure instanceof Error ? failure.message : String(failure));
		exitCode = Math.max(exitCode, status, Number(failed));
	};
	try {
		if (initialMessage !== undefined || initialImages?.length) await run(initialMessage ?? "", initialImages);
		for (const message of messages) await run(message);
		signal?.throwIfAborted();
		return { last, aborted, exitCode };
	} finally {
		unsubscribe();
	}
}

function terminalOutcome(
	{ last, aborted }: { last?: AssistantMessage; aborted: boolean },
	reportError: OneShotOptions["reportError"],
): number {
	switch (last?.stopReason) {
		case "error":
		case "aborted":
			reportError(last.errorMessage || `Request ${last.stopReason}.`);
			return 1;
		case "length":
			reportError("Response was truncated: the model reached its output token limit.");
			return 1;
		default:
			if (aborted) reportError("Request aborted.");
			return aborted ? 1 : 0;
	}
}

export async function runPrintMode(runtime: SessionRuntime, options: OneShotOptions): Promise<number> {
	const outcome = await runInitialPrompts(runtime, options);
	const { last } = outcome;
	if (!outcome.aborted && last && last.stopReason !== "error" && last.stopReason !== "aborted") {
		const text = last.content.flatMap((block) => (block.type === "text" ? [`${block.text}\n`] : [])).join("");
		await Promise.all([options.output.write(text), options.output.drain()]);
	}
	return outcome.exitCode;
}
