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
	{ initialMessage, initialImages, messages, signal }: InitialMessages & { signal?: AbortSignal },
): Promise<{ last?: AssistantMessage; aborted: boolean }> {
	let aborted = false;
	let last: AssistantMessage | undefined;
	const unsubscribe = runtime.subscribe((event) => {
		if (event.type === "message_end" && event.message.role === "assistant") last = event.message;
		if (event.type === "agent_settled") aborted = event.aborted;
	});
	try {
		signal?.throwIfAborted();
		if (initialMessage !== undefined || initialImages?.length) {
			await runtime.prompt(initialMessage ?? "", { images: initialImages });
			await runtime.waitForIdle();
		}
		for (const message of messages) {
			signal?.throwIfAborted();
			await runtime.prompt(message);
			await runtime.waitForIdle();
		}
		signal?.throwIfAborted();
		return { last, aborted };
	} finally {
		unsubscribe();
	}
}

export function terminalOutcome(
	{ last, aborted }: Awaited<ReturnType<typeof runInitialPrompts>>,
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
	return terminalOutcome(outcome, options.reportError);
}
