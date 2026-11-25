import { expect, test } from "vitest";
import {
	expandPromptTemplate,
	loadPromptTemplates,
	parseCommandArgs,
	substituteArgs,
} from "../../src/resources/index.ts";
import { resourceFixtures } from "./fixtures.ts";

const { path, file } = resourceFixtures();

test("Command arguments handle quoted spaces, empty arguments, matching escapes, and literal apostrophes", () => {
	expect(
		parseCommandArgs(String.raw`doesn't "two words" '' "" "say \"hi\"" 'it\'s fine' C:\work "C:\work dir" "foo"suffix`),
	).toEqual(["doesn't", "two words", "", "", 'say "hi"', "it's fine", "C:\\work", "C:\\work dir", "foosuffix"]);
	expect(parseCommandArgs('  "unclosed\tcontinued more')).toEqual(['"unclosed', "continued", "more"]);
	expect(parseCommandArgs("  '")).toEqual(["'"]);
	expect(parseCommandArgs(" \t\n ")).toEqual([]);
});

test("Positional, joined, default, and slice placeholders substitute once", () => {
	const pattern = `$1|$2|$10|$@|$ARGUMENTS|\${1:-A}|\${2:-B}|\${10:-C}|\${@:-D}|\${ARGUMENTS:-E}|\${@:0}|\${@:2}|\${@:3:1}|\${@:1:0}|\${@:12}`;
	expect(substituteArgs(pattern, ["a", "", "c"])).toBe("a|||a  c|a  c|a|B|C|a  c|a  c|a  c| c|c||");
	expect(substituteArgs(pattern, [])).toBe("|||||A|B|C|D|E|||||");
	expect(substituteArgs(`$1 \${2:-$@} \${1:-alt}`, ["$ARGUMENTS"])).toBe("$ARGUMENTS $@ $ARGUMENTS");
});

test("Templates load direct Markdown entries and explicit nested files, with fallback descriptions and parse diagnostics", async () => {
	const review = await file(
		"prompts/review.md",
		"---\ndescription: Review changes\nargument-hint: '[focus]'\n---\nReview $1.\n",
	);
	const long = "x".repeat(65);
	await file("prompts/fallback.md", `\n${long}\nOther line`);
	await file("prompts/invalid.md", "---\ndescription: [\n---\n");
	const nested = await file("prompts/nested/selected.md", "Explicit only");
	await file("prompts/nested/ignored.md", "Ignored");
	await file("prompts/plain.txt", "Not a prompt");
	const { templates, diagnostics } = await loadPromptTemplates({
		cwd: path(),
		agentDir: path("agent"),
		includeDefaults: false,
		promptPaths: ["prompts", nested, "missing.md", "file:///invalid%ZZ", "prompts/plain.txt"],
	});
	expect(templates.map(({ name }) => name)).toEqual(["fallback", "review", "selected"]);
	expect(templates[0]?.description).toBe(`${long.slice(0, 60)}...`);
	expect(templates[1]).toMatchObject({
		name: "review",
		description: "Review changes",
		argumentHint: "[focus]",
		filePath: review,
	});
	expect(diagnostics.map(({ path }) => path)).toEqual([
		path("prompts", "invalid.md"),
		path("missing.md"),
		"file:///invalid%ZZ",
		path("prompts", "plain.txt"),
	]);
	expect(expandPromptTemplate('/review "API compatibility"', templates)).toBe("Review API compatibility.");
	expect(expandPromptTemplate("/review", templates)).toBe("Review .");
	expect(expandPromptTemplate("/unknown args", templates)).toBe("/unknown args");
	expect(expandPromptTemplate(" /review", templates)).toBe(" /review");
});
