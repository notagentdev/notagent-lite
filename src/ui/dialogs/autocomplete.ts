import {
	type AutocompleteItem,
	type AutocompleteProvider,
	type AutocompleteSuggestions,
	fuzzyFilter,
} from "@notagent-lite/tui";
import { sanitizeLine, sanitizeText } from "../text/sanitize.ts";

type Awaitable<T> = T | Promise<T>;

/** Where a slash command comes from. */
export type CommandSource = "builtin" | "extension" | "skill" | "prompt";

/** A slash command as the editor completes it. */
export interface ChatCommand {
	readonly name: string;
	readonly description?: string;
	readonly argumentHint?: string;
	readonly source: CommandSource;
	readonly getArgumentCompletions?: (argumentPrefix: string) => Awaitable<AutocompleteItem[] | null>;
}

type Edit = { lines: string[]; cursorLine: number; cursorCol: number };

/**
 * Completes `/commands` at the start of the message (built-in, extension, skill and prompt-template commands),
 * fuzzy-ranked by name, then a command's arguments through its own completer. At most `maxResults` items.
 */
export class SlashCommandProvider implements AutocompleteProvider {
	readonly triggerCharacters = ["/"];
	private readonly commands: readonly ChatCommand[];
	private readonly maxResults: number;

	constructor(commands: readonly ChatCommand[], maxResults = 50) {
		// Names, hints and descriptions come from extensions, skills and prompt files: neutralised on entry.
		this.commands = commands.map(neutralizeCommand);
		this.maxResults = maxResults;
	}

	async getSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
	): Promise<AutocompleteSuggestions | null> {
		const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
		if (cursorLine !== 0 || !before.startsWith("/")) return null;
		const space = before.indexOf(" ");
		if (space < 0) {
			const query = before.slice(1);
			const ranked =
				query === "" ? [...this.commands] : fuzzyFilter([...this.commands], query, (command) => command.name);
			const items = ranked.slice(0, this.maxResults).map(commandItem);
			return items.length > 0 ? { items, prefix: before } : null;
		}
		const command = this.commands.find((candidate) => candidate.name === before.slice(1, space));
		if (command?.getArgumentCompletions === undefined) return null;
		const argumentPrefix = before.slice(space + 1);
		const offered = (await command.getArgumentCompletions(argumentPrefix)) ?? [];
		const items = offered.flatMap(neutralizeCompletion).slice(0, this.maxResults);
		return items.length > 0 ? { items, prefix: argumentPrefix } : null;
	}

	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItem,
		prefix: string,
	): Edit {
		const line = lines[cursorLine] ?? "";
		// A command name fills the line from its start; an argument only replaces its own prefix.
		const isCommand = line.slice(0, cursorCol) === prefix && prefix.startsWith("/");
		return replaceBeforeCursor(lines, cursorLine, cursorCol, prefix, isCommand ? `${item.value} ` : item.value);
	}
}

function neutralizeCommand(command: ChatCommand): ChatCommand {
	return {
		...command,
		name: sanitizeLine(command.name),
		description: command.description === undefined ? undefined : sanitizeLine(command.description),
		argumentHint: command.argumentHint === undefined ? undefined : sanitizeLine(command.argumentHint),
	};
}

/**
 * An item from an extension's completer with its label and description neutralised. An item whose value carries
 * control characters is not offered: the value becomes draft text, and a cleaned value would mean something else.
 */
function neutralizeCompletion(item: AutocompleteItem): AutocompleteItem[] {
	if (hasControlCharacters(item.value)) return [];
	return [
		{
			value: item.value,
			label: sanitizeLine(item.label),
			description: item.description === undefined ? undefined : sanitizeLine(item.description),
		},
	];
}

function hasControlCharacters(text: string): boolean {
	return sanitizeText(text) !== text || /[\n\r\t]/.test(text);
}

function commandItem(command: ChatCommand): AutocompleteItem {
	const source = command.source === "builtin" ? "" : ` (${command.source})`;
	const description = [command.argumentHint, command.description].filter(Boolean).join(" — ");
	return { value: `/${command.name}`, label: `/${command.name}`, description: `${description}${source}` || undefined };
}

/** Finds files for an `@` reference; the host passes the gitignore-aware walk of the tools. */
export type FileSearch = (query: string, signal: AbortSignal) => Promise<readonly string[]>;

const AT_TOKEN = /(?:^|\s)(@(?:"[^"]*|[^\s]*))$/;

/**
 * Completes `@file` references anywhere in the message from the host's file search, fuzzy-ranked by path and bounded
 * to `maxResults`. Paths with spaces or angle brackets are quoted (`@"a b.txt"`); the quote of a directory stays open for the next segment.
 */
export class FileReferenceProvider implements AutocompleteProvider {
	readonly triggerCharacters = ["@"];
	private readonly search: FileSearch;
	private readonly maxResults: number;

	constructor(search: FileSearch, maxResults = 20) {
		this.search = search;
		this.maxResults = maxResults;
	}

	async getSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		options: { signal: AbortSignal },
	): Promise<AutocompleteSuggestions | null> {
		const prefix = atToken(lines, cursorLine, cursorCol);
		if (prefix === undefined) return null;
		const query = prefix.slice(1).replace(/^"/, "");
		// File names may hold control sequences; such a path is not offered, since its value becomes draft text.
		const candidates = (await this.search(query, options.signal)).filter((path) => !hasControlCharacters(path));
		if (options.signal.aborted) return null;
		const ranked = query === "" ? [...candidates] : fuzzyFilter([...candidates], query, (path) => path);
		const items = ranked.slice(0, this.maxResults).map((path) => ({
			value: /[\s<>]/.test(path) ? `@"${path}${path.endsWith("/") ? "" : '"'}` : `@${path}`,
			label: path,
		}));
		return items.length > 0 ? { items, prefix } : null;
	}

	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItem,
		prefix: string,
	): Edit {
		// A directory stays open for the next path segment.
		const suffix = item.label.endsWith("/") ? "" : " ";
		const edit = replaceBeforeCursor(lines, cursorLine, cursorCol, prefix, item.value + suffix);
		const line = edit.lines[edit.cursorLine] ?? "";
		const open = item.value.startsWith('@"') && !item.value.endsWith('"');
		// The closing quote of the replaced reference belongs only to a reference that is still open.
		if (prefix.startsWith('@"') && !open && line[edit.cursorCol] === '"')
			edit.lines[edit.cursorLine] = line.slice(0, edit.cursorCol) + line.slice(edit.cursorCol + 1);
		return edit;
	}

	shouldTriggerFileCompletion(lines: string[], cursorLine: number, cursorCol: number): boolean {
		return atToken(lines, cursorLine, cursorCol) !== undefined;
	}
}

function atToken(lines: readonly string[], cursorLine: number, cursorCol: number): string | undefined {
	return AT_TOKEN.exec((lines[cursorLine] ?? "").slice(0, cursorCol))?.[1];
}

/**
 * Several providers as one: the first that has suggestions answers, and completing goes back to the provider whose
 * suggestions were shown.
 */
export class CombinedProvider implements AutocompleteProvider {
	readonly triggerCharacters: string[];
	private readonly providers: readonly AutocompleteProvider[];
	private lastProvider: AutocompleteProvider | undefined;

	constructor(providers: readonly AutocompleteProvider[]) {
		this.providers = providers;
		this.triggerCharacters = [...new Set(providers.flatMap((provider) => provider.triggerCharacters ?? []))];
	}

	async getSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		options: { signal: AbortSignal; force?: boolean },
	): Promise<AutocompleteSuggestions | null> {
		for (const provider of this.providers) {
			const suggestions = await provider.getSuggestions(lines, cursorLine, cursorCol, options);
			if (suggestions) {
				this.lastProvider = provider;
				return suggestions;
			}
		}
		return null;
	}

	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItem,
		prefix: string,
	): Edit {
		const provider = this.lastProvider ?? this.providers[0];
		if (provider === undefined) return { lines, cursorLine, cursorCol };
		return provider.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
	}

	shouldTriggerFileCompletion(lines: string[], cursorLine: number, cursorCol: number): boolean {
		return this.providers.some(
			(provider) => provider.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? false,
		);
	}
}

function replaceBeforeCursor(
	lines: string[],
	cursorLine: number,
	cursorCol: number,
	prefix: string,
	text: string,
): Edit {
	const line = lines[cursorLine] ?? "";
	const start = cursorCol - prefix.length;
	const next = [...lines];
	next[cursorLine] = line.slice(0, start) + text + line.slice(cursorCol);
	return { lines: next, cursorLine, cursorCol: start + text.length };
}
