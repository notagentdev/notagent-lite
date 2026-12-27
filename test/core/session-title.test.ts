import { expect, it } from "vitest";
import { fallbackThreadTitle, parseThreadTitle, threadTitlePrompt } from "../../src/core/session-title.ts";

const instructions =
	"Generate a concise, single-line task title of at most 36 characters and under five words where possible. " +
	"Start with an imperative verb. Capitalize only the first word unless the user's language, proper nouns, " +
	"acronyms, or code terms require otherwise. Preserve ticket references exactly. Write in the user's language. " +
	"Do not use quotes, markdown, or trailing punctuation. Do not answer the request.";
const prefix = `${instructions}\n\nUser prompt:\n`;

it("reduces the first message's Markdown to a single line of text", () => {
	expect(fallbackThreadTitle("Fix the **login** timeout")).toBe("Fix the login timeout");
	expect(fallbackThreadTitle("# Fix\n\n- the [login](https://example.com)\n- `timeout`\n\n---\n\nplease")).toBe(
		"Fix the login timeout please",
	);
	expect(fallbackThreadTitle(" \\*literal\\*  \n\nin a new paragraph\t here ")).toBe(
		"*literal* in a new paragraph here",
	);
	expect(fallbackThreadTitle("---\n\n")).toBeUndefined();
});

it("bounds the fallback excerpt and uses an ellipsis only beyond 60 characters", () => {
	expect(fallbackThreadTitle("🚀".repeat(60))).toBe("🚀".repeat(60));
	expect(fallbackThreadTitle("🚀".repeat(61))).toBe(`${"🚀".repeat(59)}…`);
	expect(fallbackThreadTitle(`${"x".repeat(58)} more`)).toBe(`${"x".repeat(58)}…`);
	const hidden = `<!--${"x".repeat(1996)}`;
	expect(fallbackThreadTitle(`${hidden}-->\nOutside the excerpt`)).toBeUndefined();
});

it("trims the user message without changing the title instructions", () => {
	expect(threadTitlePrompt("  Fix the login form  \n")).toBe(`${prefix}Fix the login form`);
});

it.each(["🚀", "漢", "x"])("bounds the entire prompt without splitting %s", (character) => {
	const bytes = 960 - Buffer.byteLength(prefix);
	const prompt = threadTitlePrompt(character.repeat(960 * 3));
	expect(prompt).toBe(prefix + character.repeat(Math.floor(bytes / Buffer.byteLength(character))));
	expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(960);
});

it.each([
	["  Fix  \n\t login   errors  ", "Fix login errors"],
	['"Fix login errors!"', "Fix login errors"],
	["'Fix login errors?'", "Fix login errors"],
	["`Fix login errors.`", "Fix login errors"],
	["“Fix login errors!”", "Fix login errors"],
	['"Fix login bug".', "Fix login bug"],
	["“Fix login bug”!?", "Fix login bug"],
	["Explain `parse`?", "Explain `parse`"],
	[".NET migration.", ".NET migration"],
	["!important styling!", "!important styling"],
	[`${"🚀".repeat(36)}x`, "🚀".repeat(36)],
	["\x1b]52;c;PAYLOAD\x07\x1b[31m“Fix\x00 login!”\x1b[0m", "Fix login"],
])("normalizes a plain-text title (%#)", (input, expected) => {
	expect(parseThreadTitle(input)).toBe(expected);
});

it.each(["", "  \t  ", "“”", "?!.", "\x1b[31m\x1b[0m"])("rejects an empty normalized reply (%#)", (input) => {
	expect(parseThreadTitle(input)).toBeUndefined();
});
