import { expect, test } from "vitest";
import { parseFrontmatter, stripFrontmatter } from "../../src/resources/index.ts";

test("Plain Markdown preserves whitespace and normalizes the BOM and newlines", () => {
	expect(parseFrontmatter("\uFEFF\r\n# Plain\rBody\r\n ")).toEqual({ frontmatter: {}, body: "\n# Plain\nBody\n " });
});

test("Frontmatter parses YAML and trims the body after CRLF delimiters", () => {
	const raw = "\uFEFF---\r\nname: test\r\nlist: [1, 2]\r\n---\r\n\r\n # Body \r\n";
	expect(parseFrontmatter(raw)).toEqual({ frontmatter: { name: "test", list: [1, 2] }, body: "# Body" });
	expect(stripFrontmatter(raw)).toBe("# Body");
});

test("Empty and null YAML yield an empty mapping while scalars preserve pi's parse result", () => {
	expect(parseFrontmatter("---\n---\nbody")).toEqual({ frontmatter: {}, body: "body" });
	expect(parseFrontmatter("---\nnull\n---\nbody").frontmatter).toEqual({});
	expect(parseFrontmatter("---\nscalar\n---").frontmatter).toBe("scalar");
});

test("A missing closing delimiter preserves the entire document and invalid YAML throws", () => {
	expect(parseFrontmatter("---\nfoo: [")).toEqual({ frontmatter: {}, body: "---\nfoo: [" });
	expect(() => parseFrontmatter("---\nfoo: [\n---\nbody")).toThrow();
});
