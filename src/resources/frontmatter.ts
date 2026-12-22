import { parse } from "yaml";

export function stripBom(content: string): string {
	return content.replace(/^\uFEFF/, "");
}

/** The frontmatter text between the `---` lines (undefined without frontmatter) and the body after it. */
function splitFrontmatter(content: string): { yaml?: string; body: string } {
	const normalized = stripBom(content).replace(/\r\n?/g, "\n");
	const end = normalized.startsWith("---") ? normalized.indexOf("\n---", 3) : -1;
	if (end < 0) return { body: normalized };
	return { yaml: normalized.slice(4, end), body: normalized.slice(end + 4).trim() };
}

export function parseFrontmatter<T extends Record<string, unknown> = Record<string, unknown>>(
	content: string,
): { frontmatter: T; body: string } {
	const { yaml, body } = splitFrontmatter(content);
	return { frontmatter: (yaml ? (parse(yaml) ?? {}) : {}) as T, body };
}

/**
 * The body without parsing the frontmatter, so a skill that loaded through the lenient frontmatter fallback
 * (unquoted colons) still expands.
 */
export function stripFrontmatter(content: string): string {
	return splitFrontmatter(content).body;
}
