const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const DEEP_HEADING = /^( {0,3}(?:>[ \t]?)*)#{3,6}(?=[ \t]|$)/;

/**
 * Rewrites ATX headings of level 3 to 6 as level 2 outside fenced code. Every level from 2 on renders the same
 * (`mdHeading`, bold) except that the renderer prefixes `### ` from level 3, which the chat specification
 * does not show; level 2 has no prefix.
 */
export function normalizeHeadings(markdown: string): string {
	if (!markdown.includes("###")) return markdown;
	let fence: string | undefined;
	return markdown
		.split("\n")
		.map((line) => {
			const marker = FENCE.exec(line)?.[1];
			if (fence !== undefined) {
				if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) {
					fence = undefined;
				}
				return line;
			}
			if (marker !== undefined) {
				fence = marker;
				return line;
			}
			return line.replace(DEEP_HEADING, "$1##");
		})
		.join("\n");
}

/**
 * An assistant answer that is exactly one JSON object or array becomes a fenced `json` block, pretty-printed with
 * two-space indentation. The text is re-indented token by token, never re-serialised, so numbers, duplicate keys
 * and escapes keep their spelling. While streaming, JSON cut off at the end of the text still counts.
 */
export function formatJsonAnswer(text: string, streaming: boolean): string | undefined {
	const source = text.trim();
	if (!source.startsWith("{") && !source.startsWith("[")) return undefined;
	if (!isJsonOrTruncatedJson(source, streaming)) return undefined;
	return `\`\`\`json\n${indentJson(source)}\n\`\`\``;
}

function isJsonOrTruncatedJson(source: string, streaming: boolean): boolean {
	try {
		JSON.parse(source);
		return true;
	} catch (error) {
		return streaming && error instanceof SyntaxError && failsAtEnd(error.message, source.length);
	}
}

// V8 reports a truncated document as "Unexpected end of JSON input" or with an error position at the end.
function failsAtEnd(message: string, length: number): boolean {
	if (message.includes("end of JSON input")) return true;
	const position = /at position (\d+)/.exec(message)?.[1];
	return position !== undefined && Number(position) >= length;
}

function indentJson(source: string): string {
	let output = "";
	let depth = 0;
	let inString = false;
	let escaped = false;
	let previous = "";
	const lineBreak = () => `\n${"  ".repeat(depth)}`;
	for (let index = 0; index < source.length; index++) {
		const character = source.charAt(index);
		if (inString) {
			output += character;
			if (escaped) escaped = false;
			else if (character === "\\") escaped = true;
			else if (character === '"') inString = false;
			continue;
		}
		if (/\s/.test(character)) continue;
		if (character === "{" || character === "[") {
			depth++;
			output += character;
			const next = nextNonWhitespace(source, index + 1);
			if (next !== "" && next !== (character === "{" ? "}" : "]")) output += lineBreak();
		} else if (character === "}" || character === "]") {
			depth = Math.max(0, depth - 1);
			if (previous !== (character === "}" ? "{" : "[")) output += lineBreak();
			output += character;
		} else if (character === ",") {
			output += character + lineBreak();
		} else if (character === ":") {
			output += ": ";
		} else {
			if (character === '"') inString = true;
			output += character;
		}
		previous = character;
	}
	return output;
}

function nextNonWhitespace(source: string, start: number): string {
	let index = start;
	while (index < source.length && /\s/.test(source.charAt(index))) index++;
	return source.charAt(index);
}
