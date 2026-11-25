import { isObject } from "./load.ts";

export const HOOK_OUTPUT_LIMIT = 4_000;

export type HookOutput =
	| { kind: "empty" }
	| { kind: "plain"; text: string }
	| { kind: "invalid"; error: string }
	| { kind: "structured"; decision?: "allow" | "ask" | "deny"; reason?: string; context?: string };

export function truncateText(text: string, limit: number): string {
	if (text.length <= limit) return text;
	let end = limit - 1;
	const last = text.codePointAt(end - 1);
	if (last !== undefined && last > 0xffff) end--;
	return `${text.slice(0, end)}…`;
}

function invalidOutput(detail: string): HookOutput {
	return { kind: "invalid", error: `invalid structured output; expected {"hook_output": {...}}: ${detail}` };
}

export function parseHookOutput(stdout: string): HookOutput {
	const text = stdout.trim();
	if (!text) return { kind: "empty" };
	if (!text.startsWith("{")) return { kind: "plain", text };

	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		return invalidOutput(String(error));
	}
	if (
		!isObject(parsed) ||
		Object.keys(parsed).length !== 1 ||
		!Object.hasOwn(parsed, "hook_output") ||
		!isObject(parsed.hook_output)
	) {
		return invalidOutput("expected a single hook_output object");
	}

	const { decision, reason, context } = parsed.hook_output;
	const unknown = Object.keys(parsed.hook_output).find(
		(key) => key !== "decision" && key !== "reason" && key !== "context",
	);
	if (unknown !== undefined) return invalidOutput(`unknown field "${unknown}"`);
	if (decision != null && decision !== "allow" && decision !== "ask" && decision !== "deny") {
		return invalidOutput('decision must be "allow", "ask", or "deny"');
	}
	if (reason != null && typeof reason !== "string") return invalidOutput("reason must be a string");
	if (context != null && typeof context !== "string") return invalidOutput("context must be a string");
	// JSON.parse keeps the last duplicate key. In this envelope all values are scalars
	// except hook_output, so matching full string tokens followed by a colon counts the keys.
	const keys = [...text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?/gs)].filter(([token]) => token.endsWith(":"));
	if (keys.length !== Object.keys(parsed.hook_output).length + 1) return invalidOutput("duplicate field");
	if (reason?.isWellFormed() === false || context?.isWellFormed() === false) {
		return invalidOutput("reason and context must contain valid Unicode");
	}
	const cleanContext = context?.trim();
	return {
		kind: "structured",
		decision: decision ?? undefined,
		reason: reason?.trim() || undefined,
		context: cleanContext ? truncateText(cleanContext, HOOK_OUTPUT_LIMIT) : undefined,
	};
}
