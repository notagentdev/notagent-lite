const QUOTED = /'[^']*'|"[^"]*"/g;
const ESCAPED_QUOTE = /\\['"]/;
const NESTED = /`|\$\(/;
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
	["file", /\s(?:-[a-zA-Z]*C|--compile)/],
	["find", /\s-(?:delete|exec|execdir|ok|okdir|fls|fprint\w*)\b/],
	["sort", /\s(?:-[a-zA-Z]*o|--output)/],
]);
/** One sed step that writes no file and runs no command: `5p`, `/a/,/b/d`, `$q`, `s/a/b/g`. */
const SED_ADDRESS = String.raw`(?:\d+|\$|/[^/]*/)`;
const SED_SUBSTITUTE = ["/", "|", "#", ","]
	.map((mark) => String.raw`s[${mark}][^${mark}]*[${mark}][^${mark}]*[${mark}][gpI\d]*`)
	.join("|");
const SED_STEP = String.raw`(?:${SED_ADDRESS}(?:,\+?${SED_ADDRESS})?\s*)?(?:[pdq=]|${SED_SUBSTITUTE})`;
/** A one-line script of such steps, then only file names. */
const SED_READ = new RegExp(
	String.raw`^(?!.*\n)sed(?:\s+-[nErsuz]*e?)*\s+${SED_STEP}(?:\s*;\s*${SED_STEP})*(?:\s+[^\s-]\S*)*$`,
);
const GIT_OPTIONS = String.raw`\bgit(?:\s+(?:-[cC]\s+\S+|-\S+))*\s+`;
const GIT_READ = new RegExp(`^${GIT_OPTIONS}(?:blame|diff|grep|log|ls-files|rev-parse|show|status)\\b`);
const GIT_MOVE = new RegExp(
	`${GIT_OPTIONS}(?:am|bisect|checkout|cherry-pick|clean|merge|pull|rebase|reset|restore|revert|stash|switch)\\b`,
);

/** The command with each quoted text that runs nothing replaced by its number, and these texts. */
function maskQuotes(command: string) {
	const quotes: string[] = [];
	const masked = command.replace(QUOTED, (quote) =>
		quote.startsWith('"') && NESTED.test(quote) ? quote : `_${quotes.push(quote.slice(1, -1)) - 1}_`,
	);
	return { masked, quotes };
}

/**
 * Whether every part of a command is known to only read files. It saves the snapshots of the most frequent agent
 * commands, so doubt means false.
 */
export function onlyReads(command: string): boolean {
	// The quotes around an escaped one cannot be told apart without parsing the shell language.
	if (ESCAPED_QUOTE.test(command)) return false;
	const { masked, quotes } = maskQuotes(command);
	const plain = masked.replace(HARMLESS_REDIRECT, " ");
	if (WRITES_OR_NESTS.test(plain)) return false;
	return plain
		.split(SEPARATOR)
		.map((part) => part.trim())
		.filter(Boolean)
		.every((part) => {
			const full = part.replace(/_(\d+)_/g, (mask, index) => quotes[Number(index)] ?? mask);
			if (GIT_READ.test(part)) return !/\s--output\b/.test(full);
			const name = part.split(/\s/, 1)[0] ?? "";
			if (name === "sed") return SED_READ.test(full);
			return READERS.has(name) && !READERS.get(name)?.test(full);
		});
}

/** Whether a command has a git step that can change many files without editing them, such as a branch switch. */
export function movesWorkingTree(command: string): boolean {
	return GIT_MOVE.test(maskQuotes(command).masked);
}
