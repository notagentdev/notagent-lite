import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getCapabilities, Markdown, setCapabilities } from "@notagent-lite/tui";
import { describe, expect, it } from "vitest";
import { ChatMarkdown, resolveLinkUrl } from "../../src/ui/markdown/chat-markdown.ts";
import { formatJsonAnswer, normalizeHeadings } from "../../src/ui/markdown/transform.ts";
import { getMarkdownTheme } from "../../src/ui/theme/component-themes.ts";
import { darkTheme, expectWithinWidth, frame, WIDTHS } from "./helpers.ts";

const theme = darkTheme();

function whole(text: string, width: number): readonly string[] {
	return new Markdown(text, 0, 0, getMarkdownTheme(theme), undefined, {
		transform: normalizeHeadings,
		tableFallback: "records",
	}).render(width);
}

describe("tables", () => {
	const table = "| Name | Value |\n| --- | --- |\n| alpha | first entry |\n| beta | second entry |";

	it("draws a box table when the terminal is wide enough", () => {
		const lines = frame(new ChatMarkdown({ paddingX: 0 }).render(theme, table, false, 60));
		expect(lines[0]).toMatch(/^┌─+┬─+┐$/);
	});

	it("falls back to records, separated by a rule, when the table is too cramped", () => {
		const lines = frame(new ChatMarkdown({ paddingX: 0 }).render(theme, table, false, 8));
		expect(lines.join("\n")).not.toMatch(/[┌┬┐│]/);
		expect(lines).toContain("─".repeat(8));
		expectWithinWidth(new ChatMarkdown({ paddingX: 0 }).render(theme, table, false, 8), 8);
	});
});

describe("headings", () => {
	it("draws no # prefix at any level", () => {
		const view = new ChatMarkdown({ paddingX: 0 });
		expect(frame(view.render(theme, "# One\n\n## Two\n\n### Three\n\n###### Six", false, 40))).toEqual([
			"One",
			"",
			"Two",
			"",
			"Three",
			"",
			"Six",
		]);
	});

	it("colours level 1 bold and underlined, deeper levels bold, in mdHeading", () => {
		const view = new ChatMarkdown({ paddingX: 0 });
		const [h1] = view.render(theme, "# One", false, 20);
		expect(h1).toContain(theme.getFgAnsi("mdHeading"));
		expect(h1).toContain("\x1b[4m");
		const [h3] = new ChatMarkdown({ paddingX: 0 }).render(theme, "### Three", false, 20);
		expect(h3).toContain("\x1b[1m");
		expect(h3).not.toContain("\x1b[4m");
	});

	it("leaves heading-like lines inside fenced code untouched", () => {
		expect(normalizeHeadings("```\n### code\n```\n### real")).toBe("```\n### code\n```\n## real");
		expect(normalizeHeadings("> ### quoted")).toBe("> ## quoted");
		expect(normalizeHeadings("####### seven")).toBe("####### seven");
	});
});

describe("inline and block styles", () => {
	it("shows inline code without backticks in mdCode and code fences literally", () => {
		const lines = new ChatMarkdown({ paddingX: 0 }).render(theme, "use `x`\n\n```js\nlet a = 1;\n```", false, 40);
		expect(frame(lines)).toEqual(["use x", "", "```js", "  let a = 1;", "```"]);
		expect(lines[0]).toContain(theme.fg("mdCode", "x"));
	});

	it("normalises unordered markers to '- ' and preserves them when asked", () => {
		expect(frame(new ChatMarkdown({ paddingX: 0 }).render(theme, "* a\n* b", false, 20))).toEqual(["- a", "- b"]);
		const preserving = new ChatMarkdown({ paddingX: 0, options: { preserveOrderedListMarkers: true } });
		expect(frame(preserving.render(theme, "* a\n+ b\n\n3) c", false, 20))).toEqual(["* a", "+ b", "", "3) c"]);
	});
});

describe("streaming", () => {
	const paragraphs = Array.from(Array(30).keys(), (index) => `Paragraph number ${index} with some words in it.`);

	it("renders chunked text exactly like the whole text", () => {
		const texts = [
			paragraphs.join("\n\n"),
			`${paragraphs.slice(0, 3).join("\n\n")}\n\n- a list\n- of items\n\nafter`,
			`one\n\n\n\ntwo\n\n# heading\n\nthree`,
			`plain\n\n\`\`\`ts\nconst x = 1;\n\`\`\`\n\nend`,
			`plain\n\n| a | b |\n|---|---|\n| 1 | 2 |`,
		];
		for (const text of texts) {
			for (const width of [10, 40, 80]) {
				expect(new ChatMarkdown({ paddingX: 0 }).render(theme, text, false, width)).toEqual([...whole(text, width)]);
			}
		}
	});

	it("parses only the open tail when text is appended", () => {
		const view = new ChatMarkdown({ paddingX: 0 });
		let text = "";
		for (const paragraph of paragraphs) {
			text += `${paragraph}\n\n`;
			view.render(theme, text.trim(), true, 60);
		}
		view.render(theme, `${text}tail`, true, 60);
		const before = view.stats.chunkRenders;
		view.render(theme, `${text}tail grows`, true, 60);
		expect(view.stats.chunkRenders - before).toBe(1);
		expect(view.render(theme, `${text}tail grows`, false, 60)).toEqual([...whole(`${text}tail grows`, 60)]);
	});

	it("does not freeze paragraphs that later text could change", () => {
		const view = new ChatMarkdown({ paddingX: 0 });
		const text = "see [link]\n\nmore\n\n[link]: https://example.com";
		expect(view.render(theme, text, false, 80)).toEqual([...whole(text, 80)]);
	});

	it("starts over when the text is replaced rather than extended", () => {
		const view = new ChatMarkdown({ paddingX: 0 });
		view.render(theme, "first\n\nsecond", true, 40);
		expect(frame(view.render(theme, "other\n\nthing", false, 40))).toEqual(["other", "", "thing"]);
	});

	it("keeps every row within the width", () => {
		for (const width of WIDTHS) {
			const view = new ChatMarkdown({ paddingX: 2 });
			expectWithinWidth(view.render(theme, "a 漢字漢字漢字 \x1b[31mred\x1b[0m word\n\nnext", false, width), width);
		}
	});
});

describe("JSON answers", () => {
	it("pretty-prints an answer that is exactly JSON, keeping number and escape spelling", () => {
		expect(formatJsonAnswer('{"a":1.50,"b":["x\\u0041",{}]}', false)).toBe(
			'```json\n{\n  "a": 1.50,\n  "b": [\n    "x\\u0041",\n    {}\n  ]\n}\n```',
		);
	});

	it("accepts JSON cut off at the end only while streaming", () => {
		expect(formatJsonAnswer('{"a": [1, 2', true)).toBe('```json\n{\n  "a": [\n    1,\n    2\n```');
		expect(formatJsonAnswer('{"a": [1, 2', false)).toBeUndefined();
		expect(formatJsonAnswer('{"a" 1}', true)).toBeUndefined();
		expect(formatJsonAnswer("not json", false)).toBeUndefined();
	});

	it("renders a JSON answer as a fenced json block", () => {
		const view = new ChatMarkdown({ paddingX: 0, jsonAnswers: true });
		expect(frame(view.render(theme, '{"a":1}', false, 40))).toEqual(["```json", "  {", '    "a": 1', "  }", "```"]);
	});
});

it.each([
	["fenced code", `\`\`\`text\n${"large code row\n".repeat(2500)}\`\`\``],
	["a completed simple list", "- Large list item\n".repeat(2500).trimEnd()],
])("Keeps %s unchanged as the following paragraph streams", (kind, block) => {
	expect(kind).toBeTruthy();
	const markdown = new ChatMarkdown({ paddingX: 0 });
	const text = `${block}\n\nFirst tail`;
	markdown.renderRows(theme, text, true, 60);
	const before = markdown.stats.sourceCharacters;
	const after = `${text} grew`;
	expect([...markdown.renderRows(theme, after, true, 60)]).toEqual([...whole(after, 60)]);
	expect(markdown.stats.sourceCharacters - before).toBeLessThan(100);
});

it.each([80, 4_000])("lays out only the open line and appended rows in a %i-line streaming fence", (count) => {
	const markdown = new ChatMarkdown({ paddingX: 0 });
	const source = `Before the fence.\n\n\`\`\`text\n${"A complete line of code\n".repeat(count)}unfinished`;
	expect([...markdown.renderRows(theme, source, true, 60)]).toEqual([...whole(source, 60)]);
	const before = markdown.stats.sourceCharacters;
	markdown.renderRows(theme, `${source}!`, true, 60);
	expect(markdown.stats.sourceCharacters - before).toBeLessThan(50);
	const next = `${source}!\nnext line\n`;
	const beforeLine = markdown.stats.sourceCharacters;
	expect([...markdown.renderRows(theme, next, true, 60)]).toEqual([...whole(next, 60)]);
	expect(markdown.stats.sourceCharacters - beforeLine).toBeLessThan(50);
	const closed = `${next}\`\`\`\n\nAfter the fence.`;
	expect([...markdown.renderRows(theme, closed, false, 60)]).toEqual([...whole(closed, 60)]);
});

it("retains the open-fence cache after structural Markdown and on unchanged frames", () => {
	const markdown = new ChatMarkdown({ paddingX: 0 });
	const source = `# Heading\n\n> Quote\n\n\`\`\`text\n${"Code\n".repeat(4000)}tail`;
	expect([...markdown.renderRows(theme, source, true, 60)]).toEqual([...whole(source, 60)]);
	const before = markdown.stats.sourceCharacters;
	markdown.renderRows(theme, source, true, 60);
	expect(markdown.stats.sourceCharacters).toBe(before);
	expect([...markdown.renderRows(theme, `${source}!`, true, 60)]).toEqual([...whole(`${source}!`, 60)]);
	expect(markdown.stats.sourceCharacters - before).toBeLessThan(50);
});

it("resolves file links with line suffixes and invalidates cached output when showLinkUrls changes", () => {
	const previous = getCapabilities();
	setCapabilities({ ...previous, hyperlinks: true });
	try {
		const settings = { cwd: process.cwd(), showLinkUrls: false };
		const url = pathToFileURL(resolve(settings.cwd, "README.md")).href;
		expect(resolveLinkUrl("README.md:4:2", settings)).toBe(url);
		expect(resolveLinkUrl("README.md#L4-L8", settings)).toBe(url);
		expect(resolveLinkUrl("does-not-exist.md", settings)).toBeUndefined();
		expect(resolveLinkUrl("https://example.test/\x1b[0m", settings)).toBeUndefined();
		const view = new ChatMarkdown({ paddingX: 0 }, settings);
		const render = () => view.render(theme, "[doc](README.md:4)", false, 120);
		expect(render().join("")).toContain(url);
		expect(frame(render()).join("")).not.toContain("README.md:4");
		settings.showLinkUrls = true;
		expect(frame(render()).join("")).toContain("README.md:4");
	} finally {
		setCapabilities(previous);
	}
});
