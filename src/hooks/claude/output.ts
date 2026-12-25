import { isObject } from "../load.ts";
import type { ClaudeHookEvent, ClaudeHookOutput, SpecificOutput } from "./types.ts";

export type ParsedOutput =
	| { kind: "empty" }
	| { kind: "text"; text: string }
	| { kind: "json"; output: ClaudeHookOutput; empty: boolean }
	| { kind: "invalid"; error: string };

type Check = (value: unknown) => boolean;
const string: Check = (value) => typeof value === "string";
const boolean: Check = (value) => typeof value === "boolean";
const object: Check = isObject;
const strings: Check = (value) => Array.isArray(value) && value.every(string);
const oneOf =
	(...values: string[]): Check =>
	(value) =>
		typeof value === "string" && values.includes(value);

const topLevel: Record<string, Check> = {
	continue: boolean,
	stopReason: string,
	suppressOutput: boolean,
	systemMessage: string,
	terminalSequence: string,
	rewakeSummary: string,
	decision: oneOf("approve", "block"),
	reason: string,
	hookSpecificOutput: object,
};

const context = { additionalContext: string };
const permission = { permissionDecision: oneOf("allow", "deny", "ask", "defer"), permissionDecisionReason: string };
const elicitation = { action: oneOf("accept", "decline", "cancel"), content: object };
const permissionRequest: Check = (value) =>
	isObject(value) &&
	(value.behavior === "allow" || value.behavior === "deny") &&
	(value.updatedInput === undefined || isObject(value.updatedInput)) &&
	(value.message === undefined || string(value.message)) &&
	(value.interrupt === undefined || boolean(value.interrupt));

const specific: Partial<Record<ClaudeHookEvent, Record<string, Check>>> = {
	PreToolUse: { ...permission, updatedInput: object, ...context },
	PreModelSwitch: { ...permission, permissionDecision: oneOf("allow", "deny", "ask") },
	PermissionRequest: { decision: permissionRequest },
	PostToolUse: {
		...context,
		classifierContext: string,
		updatedToolOutput: () => true,
		updatedMCPToolOutput: () => true,
	},
	PostToolUseFailure: context,
	PostToolBatch: context,
	UserPromptExpansion: context,
	PostModelSwitch: context,
	Stop: context,
	UserPromptSubmit: { ...context, sessionTitle: string, suppressOriginalPrompt: boolean },
	SessionStart: {
		...context,
		initialUserMessage: string,
		sessionTitle: string,
		watchPaths: strings,
		reloadSkills: boolean,
	},
	FileChanged: { watchPaths: strings },
	MessageDisplay: { displayContent: string },
	Elicitation: elicitation,
	ElicitationResult: elicitation,
};

function validate(value: Record<string, unknown>, event: ClaudeHookEvent): ParsedOutput {
	const invalid = (error: string): ParsedOutput => ({
		kind: "invalid",
		error: `Hook JSON output validation failed: ${error}`,
	});
	for (const [name, check] of Object.entries(topLevel)) {
		if (value[name] !== undefined && !check(value[name])) return invalid(`invalid value for "${name}"`);
	}
	const { hookSpecificOutput: raw, ...rest } = value;
	const set = Object.keys(topLevel).some((name) => value[name] !== undefined);
	if (raw === undefined) return { kind: "json", output: rest as ClaudeHookOutput, empty: !set };
	if (!isObject(raw)) return invalid('invalid value for "hookSpecificOutput"');
	if (raw.hookEventName === undefined) return invalid('hookSpecificOutput is missing the field "hookEventName"');
	if (raw.hookEventName !== event)
		return invalid(`expected hookEventName "${event}" but got ${JSON.stringify(raw.hookEventName)}`);
	const known: Record<string, unknown> = {};
	for (const [name, check] of Object.entries(specific[event] ?? {})) {
		if (raw[name] === undefined) continue;
		if (!check(raw[name])) return invalid(`invalid value for "hookSpecificOutput.${name}"`);
		known[name] = raw[name];
	}
	// Every field was checked against the tables above.
	return { kind: "json", output: { ...rest, specific: known as SpecificOutput } as ClaudeHookOutput, empty: false };
}

function parseLine(line: string): unknown {
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
}

/** Reads the stdout of a hook: one JSON object with nothing around it, or plain text. */
export function parseClaudeOutput(stdout: string, event: ClaudeHookEvent): ParsedOutput {
	const text = stdout.trim();
	if (!text) return { kind: "empty" };
	if (!text.startsWith("{") || !text.endsWith("}")) return { kind: "text", text };
	try {
		const value: unknown = JSON.parse(text);
		if (isObject(value)) return validate(value, event);
		return { kind: "text", text };
	} catch (error) {
		const lines = text.split(/\r?\n/).filter((line) => line.trim());
		const values = lines.map(parseLine);
		if (lines.length > 1 && values.every((value) => value !== undefined)) {
			const sets = (value: unknown) =>
				isObject(value) && Object.keys(topLevel).some((name) => value[name] !== undefined);
			if (!values.some(sets)) return { kind: "text", text };
		}
		return { kind: "invalid", error: `Hook output is not valid JSON: ${String(error)}` };
	}
}

/** The answer of an async hook can stand on one line between other text. */
export function parseAsyncOutput(stdout: string, event: ClaudeHookEvent): ClaudeHookOutput | undefined {
	const whole = parseClaudeOutput(stdout, event);
	if (whole.kind === "json") return whole.output;
	for (const line of stdout.split(/\r?\n/)) {
		const value = parseLine(line);
		if (!isObject(value)) continue;
		const parsed = validate(value, event);
		if (parsed.kind === "json" && !parsed.empty) return parsed.output;
	}
	return undefined;
}

const TERMINAL_SEQUENCES =
	/^(?:\u001b\](?:0|1|2|9|99|777)(?:;[^\u0000-\u001f\u007f-\u009f]*)?(?:\u0007|\u001b\\)|\u0007)+$/;

/** The sequence when it holds only titles, notifications and bells, which cannot damage the screen. */
export function safeTerminalSequence(sequence: string | undefined): string | undefined {
	return sequence !== undefined && TERMINAL_SEQUENCES.test(sequence) ? sequence : undefined;
}

/** Text for the model, in a reminder whose tags the text cannot close. */
export function reminder(text: string): string {
	const escaped = text.replace(/<(\/?system-reminder)/gi, "&lt;$1");
	return `<system-reminder>\n${escaped}\n</system-reminder>`;
}
