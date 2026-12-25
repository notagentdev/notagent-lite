/**
 * The variables of a CLAUDE_ENV_FILE for a shell that cannot run it. Undefined when a line is more than a plain
 * assignment, because then only a POSIX shell can tell the values.
 */
export function plainAssignments(content: string): Record<string, string> | undefined {
	const variables: Record<string, string> = {};
	for (const line of content.split(/\r?\n/)) {
		if (!line.trim() || line.trimStart().startsWith("#")) continue;
		const match =
			/^(?:export\s+|declare\s+-x\s+)?([A-Za-z_]\w*)=((?:[\w@%+=:,./-]|'[^']*'|"(?:[^"\\$`]|\\.)*")*)\s*$/.exec(line);
		if (!match?.[1]) return undefined;
		variables[match[1]] = (match[2] ?? "").replace(
			/'([^']*)'|"((?:[^"\\]|\\.)*)"/g,
			(...[, single, double]: string[]) =>
				single !== undefined ? single : (double ?? "").replace(/\\([$`"\\])/g, "$1"),
		);
	}
	return variables;
}
