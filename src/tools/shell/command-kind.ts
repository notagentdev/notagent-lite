const QUOTED = /'[^']*'|"[^"$`]*"/g;
const HARMLESS_REDIRECT = /\d?>\s*\/dev\/null|\d?>&\d/g;
const WRITES_OR_NESTS = /[>`]|\$\(|<\(/;
const SEPARATOR = /&&|\|\||[;|&\n]/;

/** Commands that only read, each with the arguments that make it write. */
const READERS = new Map<string, RegExp | undefined>([
	...["basename", "cat", "cd", "cut", "date", "diff", "dirname", "du", "echo", "file", "grep", "head", "jq"].map(
		(name) => [name, undefined] as const,
	),
	...["ls", "nl", "printf", "ps", "pwd", "rg", "stat", "tail", "test", "tr", "true", "wc", "which"].map(
		(name) => [name, undefined] as const,
	),
	["find", /\s-(?:delete|exec|execdir|ok|okdir|fls|fprint\w*)\b/],
	["sed", /\s(?:-[a-zA-Z]*i|--in-place)/],
	["sort", /\s(?:-[a-zA-Z]*o|--output)/],
]);
const GIT_OPTIONS = String.raw`\bgit(?:\s+(?:-[cC]\s+\S+|-\S+))*\s+`;
const GIT_READ = new RegExp(`^${GIT_OPTIONS}(?:blame|diff|grep|log|ls-files|rev-parse|show|status)\\b`);
const GIT_MOVE = new RegExp(
	`${GIT_OPTIONS}(?:am|bisect|checkout|cherry-pick|clean|merge|pull|rebase|reset|restore|revert|stash|switch)\\b`,
);

/**
 * Whether every part of a command is known to only read files. It saves the snapshots of the most frequent agent
 * commands, so doubt means false.
 */
export function onlyReads(command: string): boolean {
	const plain = command.replace(QUOTED, "_").replace(HARMLESS_REDIRECT, " ");
	if (WRITES_OR_NESTS.test(plain)) return false;
	return plain
		.split(SEPARATOR)
		.map((part) => part.trim())
		.filter(Boolean)
		.every((part) => {
			if (GIT_READ.test(part)) return !/\s--output\b/.test(part);
			const name = part.split(/\s/, 1)[0] ?? "";
			return READERS.has(name) && !READERS.get(name)?.test(part);
		});
}

/** Whether a command has a git step that can change many files without editing them, such as a branch switch. */
export function movesWorkingTree(command: string): boolean {
	return GIT_MOVE.test(command.replace(QUOTED, "_"));
}
