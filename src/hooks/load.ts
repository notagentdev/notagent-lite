import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { HookDeclaration, HookEvent, HookLoadDiagnostic } from "./types.ts";

export const HOOK_EVENTS = [
	"PreToolUse",
	"PostToolUse",
	"PostToolUseFailure",
	"UserPromptSubmit",
	"UserPromptQueued",
	"TurnStarted",
	"Stop",
	"StopFailure",
	"Interrupt",
	"SessionStart",
	"SessionEnd",
	"PreCompact",
	"PostCompact",
	"Notification",
] as const satisfies readonly HookEvent[];

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 300_000;
const fields = new Set(["event", "command", "matcher", "timeout_ms"]);

export interface LoadHooksOptions {
	agentDir: string;
	cwd: string;
	projectTrusted: boolean;
	/** Use the same comment handling as the Claude loader for shared hooks.json files. */
	cleanSettings?: (text: string) => string;
}

export function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isToolEvent(event: HookEvent): boolean {
	return event === "PreToolUse" || event === "PostToolUse" || event === "PostToolUseFailure";
}

export function matcherNames(matcher: string): string[] {
	return matcher
		.split(",")
		.map((name) => name.trim())
		.filter(Boolean);
}

function validate(raw: unknown, source: string): HookDeclaration | string {
	if (!isObject(raw)) return "hook entry must be an object";

	const unknown = Object.keys(raw)
		.filter((key) => !fields.has(key))
		.sort();
	if (unknown.includes("timeout")) return 'hook field "timeout" is not supported; use "timeout_ms"';
	if (unknown.length) return `hook has unknown field(s): ${unknown.join(", ")}`;

	const event = HOOK_EVENTS.find((name) => name === raw.event);
	if (!event) {
		const value = typeof raw.event === "string" ? raw.event : (JSON.stringify(raw.event) ?? "undefined");
		return `unknown event "${value}". Valid events: ${HOOK_EVENTS.join(", ")}`;
	}

	const command = typeof raw.command === "string" ? raw.command.trim() : "";
	if (!command) return `hook for ${event} has no command`;

	let matcher: string | undefined;
	if (Object.hasOwn(raw, "matcher")) {
		matcher = typeof raw.matcher === "string" ? raw.matcher.trim() : "";
		if (!matcher || matcherNames(matcher).length === 0) return `hook for ${event} has an empty matcher`;
		if (!isToolEvent(event)) return `hook for ${event} declares a matcher, but only tool events carry a tool name`;
	}

	const timeout = Object.hasOwn(raw, "timeout_ms") ? raw.timeout_ms : DEFAULT_TIMEOUT_MS;
	if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 0 || Object.is(timeout, -0)) {
		return `hook for ${event} has an invalid timeout_ms`;
	}
	if (timeout < 1 || timeout > MAX_TIMEOUT_MS) {
		return `hook for ${event} has timeout_ms ${timeout}; expected an integer from 1 through ${MAX_TIMEOUT_MS}`;
	}

	return { event, command, ...(matcher === undefined ? {} : { matcher }), timeout_ms: timeout, source };
}

function declarationWarning(source: string, detail: string): HookLoadDiagnostic {
	return { level: "warning", source, message: `Hook declaration in ${source}: ${detail}` };
}

async function readEntries(
	source: string,
	diagnostics: HookLoadDiagnostic[],
	clean: (text: string) => string = (text) => text,
): Promise<readonly unknown[]> {
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(source));
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
			diagnostics.push(declarationWarning(source, `cannot read: ${String(error)}`));
		}
		return [];
	}

	let parsed: unknown;
	try {
		// The number alone cannot distinguish a JSON integer from 1.0 or 1e0.
		parsed = JSON.parse(clean(text), (key: string, value: unknown, context?: { source?: string }) =>
			key === "timeout_ms" && typeof value === "number" && context?.source && !/^\d+$/.test(context.source)
				? Number.NaN
				: value,
		);
	} catch (error) {
		diagnostics.push(declarationWarning(source, `invalid JSON: ${String(error)}`));
		return [];
	}

	const entries = isObject(parsed) ? parsed.hooks : parsed;
	if (Array.isArray(entries)) return entries;
	// Hooks in Claude Code format, which loadClaudeHooks reads.
	if (isObject(entries) || (isObject(parsed) && parsed.disableAllHooks !== undefined)) return [];
	diagnostics.push(declarationWarning(source, "expected an array of hooks, or an object with a hooks array"));
	return [];
}

export async function loadHooks(options: LoadHooksOptions): Promise<{
	hooks: HookDeclaration[];
	diagnostics: HookLoadDiagnostic[];
}> {
	const { agentDir, cwd, projectTrusted } = options;
	const sources = [join(agentDir, "hooks.json")];
	if (projectTrusted) sources.push(join(cwd, ".notagent-lite", "hooks.json"));

	const hooks: HookDeclaration[] = [];
	const diagnostics: HookLoadDiagnostic[] = [];
	for (const source of sources) {
		for (const entry of await readEntries(source, diagnostics, options.cleanSettings)) {
			const result = validate(entry, source);
			if (typeof result === "string") diagnostics.push(declarationWarning(source, result));
			else hooks.push(result);
		}
	}

	const firstSources = new Map<string, string>();
	for (const { event, matcher, command, timeout_ms, source } of hooks) {
		const key = JSON.stringify([event, matcher, command, timeout_ms]);
		const first = firstSources.get(key);
		if (first === undefined) firstSources.set(key, source);
		else
			diagnostics.push(
				declarationWarning(source, `duplicate hook for ${event} also declared in ${first}; both declarations will run`),
			);
	}
	return { hooks, diagnostics };
}
