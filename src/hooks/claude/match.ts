import type { ClaudeHookEvent } from "./types.ts";

const NO_MATCHER: ReadonlySet<ClaudeHookEvent> = new Set([
	"UserPromptSubmit",
	"PostToolBatch",
	"Stop",
	"TeammateIdle",
	"TaskCreated",
	"TaskCompleted",
	"WorktreeCreate",
	"WorktreeRemove",
	"MessageDisplay",
	"CwdChanged",
]);

/** Whether a matcher selects one of the names that the subject of an event goes by. */
export function matches(event: ClaudeHookEvent, matcher: string | undefined, subjects: readonly string[]): boolean {
	if (matcher === undefined || matcher === "" || matcher === "*" || NO_MATCHER.has(event)) return true;
	const narrow = event === "FileChanged" || event === "StopFailure";
	if (narrow ? /^[A-Za-z0-9_|]+$/.test(matcher) : /^[A-Za-z0-9_\- ,|]+$/.test(matcher)) {
		const names = matcher.split(narrow ? "|" : /[|,]/).map((name) => name.trim());
		return subjects.some((subject) => names.includes(subject));
	}
	try {
		const pattern = new RegExp(matcher);
		return subjects.some((subject) => pattern.test(subject));
	} catch {
		// `.envrc|*.env` names files to watch and need not be a valid expression.
		return event === "FileChanged" && matcher.split("|").some((name) => subjects.includes(name));
	}
}

interface ShellParts {
	/** Every simple command, with those inside subshells, `$()` and backticks. */
	commands: string[];
	/** Whether a part of the command is only known when it runs. */
	dynamic: boolean;
}

/** The index after the quote, substitution or group that starts at `start`, or -1 when it does not end. */
function closing(text: string, start: number, close: string): number {
	for (let index = start; index < text.length; index++) {
		const char = text[index];
		if (char === close) return index + 1;
		if (char === "\\") index++;
		else if (close !== '"' && char === "'") {
			index = text.indexOf("'", index + 1);
			if (index < 0) return -1;
		} else if (close !== '"' && char === '"') {
			const end = closing(text, index + 1, '"');
			if (end < 0) return -1;
			index = end - 1;
		} else if (char === "(" && (close === ")" || text[index - 1] === "$")) {
			const end = closing(text, index + 1, ")");
			if (end < 0) return -1;
			index = end - 1;
		}
	}
	return -1;
}

/** Splits a shell command into its simple commands. Returns undefined when it cannot be split. */
export function splitShell(source: string): ShellParts | undefined {
	const text = source.replace(/\\\r?\n/g, "");
	const parts: ShellParts = { commands: [], dynamic: false };
	const documents: { end: string; tabs: boolean; quoted: boolean }[] = [];
	let current = "";
	let operand = false;
	const nested = (inner: string): boolean => {
		const split = splitShell(inner);
		if (!split) return false;
		parts.commands.push(...split.commands);
		return true;
	};
	/** Runs `nested` on every substitution of a double-quoted text or here-document. */
	const substitutions = (body: string): boolean => {
		for (let index = 0; index < body.length; index++) {
			const char = body[index];
			if (char === "\\") index++;
			else if (char === "`" || (char === "$" && body[index + 1] === "(")) {
				const open = char === "`" ? index + 1 : index + 2;
				const end = closing(body, open, char === "`" ? "`" : ")");
				if (end < 0 || !nested(body.slice(open, end - 1))) return false;
				parts.dynamic = true;
				index = end - 1;
			} else if (char === "$" && /[A-Za-z_{]/.test(body[index + 1] ?? "")) parts.dynamic = true;
		}
		return true;
	};
	const finish = () => {
		const command = current.trim();
		if (command) parts.commands.push(command);
		current = "";
		return command !== "";
	};
	for (let index = 0; index < text.length; index++) {
		const char = text[index] ?? "";
		const next = text[index + 1];
		if (char === "\\") {
			current += char + (next ?? "");
			index++;
		} else if (char === "'") {
			const end = text.indexOf("'", index + 1);
			if (end < 0) return undefined;
			current += text.slice(index, end + 1);
			index = end;
		} else if (char === '"') {
			const end = closing(text, index + 1, '"');
			if (end < 0 || !substitutions(text.slice(index + 1, end - 1))) return undefined;
			current += text.slice(index, end);
			index = end - 1;
		} else if (char === "`" || ((char === "$" || char === "<" || char === ">") && next === "(")) {
			const open = char === "`" ? index + 1 : index + 2;
			const end = closing(text, open, char === "`" ? "`" : ")");
			if (end < 0 || !nested(text.slice(open, end - 1))) return undefined;
			parts.dynamic = true;
			current += text.slice(index, end);
			index = end - 1;
		} else if (char === "#" && /(?:^|\s)$/.test(current)) {
			while (index + 1 < text.length && text[index + 1] !== "\n") index++;
		} else if (char === "<" && next === "<" && text[index + 2] !== "<") {
			const document = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([^\s'"|&;<>()]+))/.exec(text.slice(index));
			if (!document) return undefined;
			const [all, dash, single, double, plain] = document;
			documents.push({
				end: single ?? double ?? plain ?? "",
				tabs: dash === "-",
				quoted: plain === undefined || all.includes("\\"),
			});
			current += all;
			index += all.length - 1;
		} else if (char === "\n") {
			finish();
			operand = false;
			for (const { end, tabs, quoted } of documents.splice(0)) {
				let body = "";
				for (;;) {
					if (index + 1 >= text.length) return undefined;
					const stop = text.indexOf("\n", index + 1);
					const line = text.slice(index + 1, stop < 0 ? text.length : stop);
					index = stop < 0 ? text.length : stop;
					if ((tabs ? line.replace(/^\t+/, "") : line) === end) break;
					body += `${line}\n`;
				}
				if (!quoted && !substitutions(body)) return undefined;
			}
		} else if ((char === "&" && (next === ">" || /[<>]$/.test(current))) || (char === "|" && /> *$/.test(current))) {
			// `&>`, `2>&1` and `>|` are redirections.
			current += char;
		} else if (char === "&" || char === "|" || char === ";" || char === "(" || char === ")") {
			const some = finish();
			operand = (char === "&" || char === "|") && next === char && (some || operand || index > 0);
			if (next === char || (char === "|" && next === "&")) index++;
		} else {
			if (char === "$" && /[A-Za-z_{]/.test(next ?? "")) parts.dynamic = true;
			if (/\S/.test(char)) operand = false;
			current += char;
		}
	}
	finish();
	// Nothing follows the last `&&` or `||`, or a here-document has no body.
	return operand || documents.length ? undefined : parts;
}

const ASSIGNMENT = /^[A-Za-z_]\w*\+?=(?:'[^']*'|"(?:[^"\\]|\\.)*"|\$\([^)]*\)|`[^`]*`|\\.|[^\s'"\\])*(?:\s+|$)/;
const WRAPPERS = [
	/^(?:if|then|elif|else|while|until|do|!|\{)\s+/,
	/^timeout\s+(?:(?:-[a-z]*[ks]|--kill-after|--signal)\s+\S+\s+|-\S+\s+)*[\d.]+[smhd]?\s+/,
	/^time\s+(?:-p\s+)?/,
	/^nice\s+(?:-n\s*-?\d+\s+|-\d+\s+|--adjustment=\S+\s+)?/,
	/^(?:nohup|builtin|noglob)\s+/,
	/^stdbuf\s+(?:(?:-[ioe]|--(?:input|output|error))\s+\S+\s+|-\S+\s+)+/,
	/^command\s+(?!-)/,
	/^xargs\s+(?!-)/,
];

const REDIRECTION = /(?:\d*(?:<<<|<<-?|<>|<&|>>|>\||>&|<|>)|&>>?)\s*/y;

/** The words of a simple command as they are written, without redirections. */
function shellWords(command: string): string[] {
	const words: string[] = [];
	let word = "";
	let target = false;
	const finish = () => {
		if (!word) return;
		if (!target) words.push(word);
		target = false;
		word = "";
	};
	for (let index = 0; index < command.length; ) {
		const char = command[index] ?? "";
		const group = command[index + 1] === "(" && /[$<>]/.test(char);
		if (/\s/.test(char)) {
			finish();
			index++;
			continue;
		}
		if (!group && (/[<>&]/.test(char) || (word === "" && /\d/.test(char)))) {
			REDIRECTION.lastIndex = index;
			if (REDIRECTION.test(command)) {
				finish();
				target = true;
				index = REDIRECTION.lastIndex;
				continue;
			}
		}
		let end = index + 1;
		if (char === "\\") end++;
		else if (char === "'") end = command.indexOf("'", end) + 1;
		else if (char === '"' || char === "`") end = closing(command, end, char);
		else if (group) end = closing(command, index + 2, ")");
		if (end <= 0) end = command.length;
		word += command.slice(index, end);
		index = end;
	}
	finish();
	return words;
}

/** A word without its quotes, unless they hold spaces: those would look like the end of the word. */
function unquoted(word: string): string {
	const text = word.replace(
		/\\([\s\S])|'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"/g,
		(...[, escaped, single, double]: (string | undefined)[]) =>
			escaped ?? single ?? double?.replace(/\\(["\\$`])/g, "$1") ?? "",
	);
	return /\s/.test(text) ? word : text;
}

/** The ways to write a simple command that mean the same to Bash. */
function bashSpellings(command: string): Set<string> {
	const words = shellWords(command);
	return new Set([command, words.join(" "), words.map(unquoted).join(" ")]);
}

/** A simple command and what is left of it without assignments and wrappers in front of it. */
function* withoutPrefixes(command: string): Generator<string> {
	let text = command;
	for (;;) {
		yield text;
		const prefix = [ASSIGNMENT, ...WRAPPERS].map((pattern) => pattern.exec(text)?.[0]).find(Boolean);
		if (!prefix) return;
		text = text.slice(prefix.length);
	}
}

function wildcard(pattern: string, flags = ""): RegExp {
	const body = pattern
		.split("*")
		.map((part) => part.replace(/[\\^$.+?()[\]{}|]/g, "\\$&"))
		.join("[\\s\\S]*");
	return new RegExp(`^${body}$`, flags);
}

/** Whether a Bash or PowerShell permission pattern selects a command. In doubt it does. */
export function matchesCommand(pattern: string, command: string, dialect: "bash" | "powershell"): boolean {
	const normalized = pattern.trim().replace(/:\*$/, " *");
	if (normalized === "*" || normalized === "") return true;
	const flags = dialect === "powershell" ? "i" : "";
	const expressions = [wildcard(normalized, flags)];
	if (normalized.endsWith(" *") && normalized.indexOf("*") === normalized.length - 1)
		expressions.push(wildcard(normalized.slice(0, -2), flags));
	const parts = dialect === "bash" ? splitShell(command) : splitPowerShell(command);
	if (!parts) return true;
	const commandNameOnly = /^\S+$/.test(normalized.replace(/\s*\*$/, "")) && !/\*./.test(normalized);
	if (parts.dynamic && !commandNameOnly) return true;
	return parts.commands.some((part) => {
		for (const spelling of dialect === "bash" ? bashSpellings(part) : [part]) {
			for (const text of withoutPrefixes(spelling)) {
				if (expressions.some((expression) => expression.test(text))) return true;
			}
		}
		return false;
	});
}

function splitPowerShell(command: string): ShellParts | undefined {
	const texts: string[] = [];
	const masked = command.replace(/'(?:[^']|'')*'|"(?:[^"`]|`[\s\S]|"")*"/g, (quote) => {
		texts.push(quote);
		return `\u0000${texts.length - 1}\u0000`;
	});
	if (/['"]/.test(masked)) return undefined;
	const restore = (part: string) => part.replace(/\0(\d+)\0/g, (mask, index) => texts[Number(index)] ?? mask);
	return {
		commands: masked
			.split(/&&|\|\||[;|\n(){}]/)
			.flatMap((part) => [restore(part).trim(), restore(part.replace(/\s+/g, " ")).trim()])
			.filter(Boolean),
		dynamic: /\$/.test(masked) || texts.some((quote) => quote.startsWith('"') && quote.includes("$")),
	};
}

export interface PermissionRule {
	tool: string;
	specifier?: string;
}

export function parseRule(rule: string): PermissionRule | undefined {
	const match = /^\s*([^()\s]+)\s*(?:\(([\s\S]*)\))?\s*$/.exec(rule);
	if (!match?.[1]) return undefined;
	const specifier = match[2]?.trim();
	return { tool: match[1], ...(specifier && specifier !== "*" ? { specifier } : {}) };
}

export function matchesToolName(rule: PermissionRule, names: readonly string[]): boolean {
	const pattern = wildcard(rule.tool);
	return names.some((name) => pattern.test(name));
}
