export type { InteractiveModeOptions, InteractiveTrustOptions } from "./interactive/index.ts";
export { type JsonAgentSessionEvent, jsonEventWriter, runJsonMode, toJsonEvent } from "./json.ts";
export { createOutputChannel, type OutputChannel, type OutputWriter } from "./output.ts";
export { type OneShotOptions, runPrintMode } from "./print.ts";
export * from "./rpc/index.ts";
export type { InitialMessages } from "./types.ts";

/** Loads the terminal application only when the interactive mode is chosen. */
export async function runInteractiveMode(
	...args: Parameters<typeof import("./interactive/app.ts").runInteractiveMode>
) {
	const { runInteractiveMode } = await import("./interactive/app.ts");
	return runInteractiveMode(...args);
}
