import { isDeepStrictEqual } from "node:util";
import { formatJson, isRecord, parseJsonObject } from "./files.ts";

/** Replaces the comments of a JSON text with blanks, so every other character keeps its position. */
export function blankComments(text: string): string {
	// Match strings first so comment markers inside URLs and other values survive.
	return text.replace(/"(?:[^"\\]|\\[\s\S])*"|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)/g, (token) => {
		if (token.startsWith('"')) return token;
		if (token.startsWith("/*") && !token.slice(2).endsWith("*/"))
			throw new SyntaxError("Unterminated settings comment");
		return token.replace(/[^\r\n]/g, " ");
	});
}

interface JsonValue {
	start: number;
	end: number;
	/** The members of an object; undefined for every other value. */
	members?: JsonMember[];
}

interface JsonMember {
	key: string;
	start: number;
	value: JsonValue;
	/** The position of the comma after the value. */
	comma?: number;
}

/** The positions of the root object and everything in it. The text is valid JSON without comments. */
function locate(json: string): JsonValue {
	const tokens = [...json.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}[\],:]|[^\s{}[\],:"]+/g)];
	let next = 0;
	function take() {
		const token = tokens[next++];
		if (!token) throw new SyntaxError("Unexpected end of JSON");
		return { text: token[0], start: token.index, end: token.index + token[0].length };
	}
	function value(): JsonValue {
		const first = take();
		if (first.text !== "{" && first.text !== "[") return first;
		const members: JsonMember[] = [];
		const close = first.text === "{" ? "}" : "]";
		while (tokens[next]?.[0] !== close) {
			const start = tokens[next]?.index ?? first.end;
			let key = "";
			if (close === "}") {
				key = JSON.parse(take().text);
				take();
			}
			const member: JsonMember = { key, start, value: value() };
			members.push(member);
			if (tokens[next]?.[0] === ",") member.comma = take().start;
		}
		return { start: first.start, end: take().end, members: close === "}" ? members : undefined };
	}
	return value();
}

/**
 * The JSON object text with its content changed to `data`. A text with comments keeps them, and only the members that
 * differ are written again.
 */
export function updateJsonText(text: string, data: object): string {
	const json = blankComments(text);
	if (json === text) return formatJson(data);
	const target = parseJsonObject(formatJson(data));
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	const unit = /^([ \t]+)"/m.exec(json)?.[1] ?? "  ";
	const edits: { start: number; end: number; text: string }[] = [];
	const format = (value: unknown, depth: number) =>
		JSON.stringify(value, null, unit).replaceAll("\n", eol + unit.repeat(depth));

	function remove({ start, value, comma }: JsonMember): void {
		let end = value.end;
		if (comma !== undefined) {
			if (json.slice(end, comma).trim() === "" && text.slice(end, comma).trim() === "") end = comma + 1;
			else edits.push({ start: comma, end: comma + 1, text: "" });
		}
		// A member alone on its line takes the line with it.
		const before = /\r?\n[ \t]*$/.exec(text.slice(0, start));
		if (before && /^[ \t]*(?:\r?\n|$)/.test(text.slice(end))) start = before.index;
		edits.push({ start, end, text: "" });
	}

	function update(node: JsonValue, current: Record<string, unknown>, wanted: Record<string, unknown>, depth: number) {
		let last: JsonMember | undefined;
		for (const member of node.members ?? []) {
			if (!Object.hasOwn(wanted, member.key)) {
				remove(member);
				continue;
			}
			last = member;
			const from = current[member.key];
			const to = wanted[member.key];
			if (isDeepStrictEqual(from, to)) continue;
			if (isRecord(from) && isRecord(to)) update(member.value, from, to, depth + 1);
			else edits.push({ start: member.value.start, end: member.value.end, text: format(to, depth) });
		}
		const added = Object.entries(wanted).filter(([key]) => !Object.hasOwn(current, key));
		if (!added.length) {
			if (last?.comma !== undefined) edits.push({ start: last.comma, end: last.comma + 1, text: "" });
			return;
		}
		if (last && last.comma === undefined) edits.push({ start: last.value.end, end: last.value.end, text: "," });
		// New members follow the last comment of the object.
		const close = node.end - 1;
		const at = text.slice(0, close).trimEnd().length;
		const rows = added.map(([key, value]) => `${unit.repeat(depth)}${JSON.stringify(key)}: ${format(value, depth)}`);
		const block = eol + rows.join(`,${eol}`);
		if (text.slice(at, close).includes("\n")) edits.push({ start: at, end: at, text: block });
		else edits.push({ start: at, end: close, text: block + eol + unit.repeat(depth - 1) });
	}

	update(locate(json.replace(/^\uFEFF/, " ")), parseJsonObject(json), target, 1);
	let updated = "";
	let offset = 0;
	for (const edit of edits.sort((a, b) => a.start - b.start)) {
		updated += text.slice(offset, edit.start) + edit.text;
		offset = edit.end;
	}
	updated += text.slice(offset);
	// Duplicate keys have no single position to change.
	return isDeepStrictEqual(readBack(updated), target) ? updated : formatJson(data);
}

function readBack(text: string): Record<string, unknown> | undefined {
	try {
		return parseJsonObject(blankComments(text));
	} catch {
		return undefined;
	}
}
