import { parse } from "yaml";

export function stripBom(content: string): string {
	return content.replace(/^\uFEFF/, "");
}

export function parseFrontmatter<T extends Record<string, unknown> = Record<string, unknown>>(
	content: string,
): { frontmatter: T; body: string } {
	const normalized = stripBom(content).replace(/\r\n?/g, "\n");
	const end = normalized.startsWith("---") ? normalized.indexOf("\n---", 3) : -1;
	if (end < 0) return { frontmatter: {} as T, body: normalized };

	const yaml = normalized.slice(4, end);
	return {
		frontmatter: (yaml ? (parse(yaml) ?? {}) : {}) as T,
		body: normalized.slice(end + 4).trim(),
	};
}

export function stripFrontmatter(content: string): string {
	return parseFrontmatter(content).body;
}
