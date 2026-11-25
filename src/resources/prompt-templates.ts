import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { SourceInfo } from "../config/index.ts";
import type { DiscoveryOptions, DiscoverySnapshot, ResourcePath } from "./discovery.ts";
import {
	conventionalPaths,
	directoryEntries,
	discoverResources,
	entryKind,
	localPaths,
	resolveResourcePath,
	warn,
} from "./discovery.ts";
import { parseFrontmatter } from "./frontmatter.ts";
import type {
	LoadPromptTemplatesOptions,
	LoadPromptTemplatesResult,
	PromptTemplate,
	ResourceDiagnostic,
} from "./types.ts";

function quotedArgument(text: string, start: number): { value: string; end: number } | undefined {
	const quote = text[start];
	let value = "";
	for (let index = start + 1; index < text.length; index++) {
		const character = text[index];
		if (character === quote) return { value, end: index };
		if (character === "\\" && text[index + 1] === quote) {
			value += quote;
			index++;
		} else {
			value += character;
		}
	}
	return undefined;
}

export function parseCommandArgs(text: string): string[] {
	const args: string[] = [];
	let token: string | undefined;
	for (let index = 0; index < text.length; index++) {
		const character = text.charAt(index);
		if (/\s/.test(character)) {
			if (token !== undefined) args.push(token);
			token = undefined;
			continue;
		}
		if (token === undefined && (character === '"' || character === "'")) {
			const quoted = quotedArgument(text, index);
			if (quoted) {
				token = quoted.value;
				index = quoted.end;
				continue;
			}
		}
		token = (token ?? "") + character;
	}
	if (token !== undefined) args.push(token);
	return args;
}

export function substituteArgs(content: string, args: string[]): string {
	const all = args.join(" ");
	const argument = (target: string): string =>
		target === "@" || target === "ARGUMENTS" ? all : (args[Number(target) - 1] ?? "");
	return content.replace(
		/\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g,
		(match: string, fallbackTarget?: string, fallback?: string, offset?: string, length?: string, simple?: string) => {
			if (fallbackTarget !== undefined) return argument(fallbackTarget) || (fallback ?? "");
			if (offset !== undefined) {
				const start = Math.max(0, Number(offset) - 1);
				return args.slice(start, length === undefined ? undefined : start + Number(length)).join(" ");
			}
			return simple === undefined ? match : argument(simple);
		},
	);
}

async function listTemplateFiles(dir: string, diagnostics: ResourceDiagnostic[]): Promise<string[]> {
	const files: string[] = [];
	for (const entry of await directoryEntries(dir, diagnostics)) {
		if (!entry.name.endsWith(".md")) continue;
		const path = join(dir, entry.name);
		if (entry.isFile() || (entry.isSymbolicLink() && (await entryKind(path, diagnostics, true))?.isFile())) {
			files.push(path);
		}
	}
	return files;
}

async function loadTemplate(
	path: string,
	sourceInfo: SourceInfo,
	diagnostics: ResourceDiagnostic[],
): Promise<PromptTemplate | undefined> {
	try {
		const { frontmatter, body } = parseFrontmatter(await readFile(path, "utf8"));
		const firstLine = body.split("\n").find((line) => line.trim()) ?? "";
		const description =
			typeof frontmatter.description === "string" && frontmatter.description
				? frontmatter.description
				: firstLine.length > 60
					? `${firstLine.slice(0, 60)}...`
					: firstLine;
		const hint = frontmatter["argument-hint"];
		return {
			name: basename(path, ".md"),
			description,
			...(typeof hint === "string" && hint && { argumentHint: hint }),
			content: body,
			sourceInfo,
			filePath: path,
		};
	} catch (error) {
		warn(diagnostics, path, error);
		return undefined;
	}
}

export function discoverPromptTemplatesSnapshot(paths: ResourcePath[], previous?: DiscoverySnapshot<PromptTemplate>) {
	return discoverResources("prompt", paths, listTemplateFiles, loadTemplate, previous);
}

export async function discoverPromptTemplates(paths: ResourcePath[]): Promise<LoadPromptTemplatesResult> {
	const { items, diagnostics } = await discoverPromptTemplatesSnapshot(paths);
	return { templates: items, diagnostics };
}

export function loadPromptTemplates(
	options: LoadPromptTemplatesOptions & Pick<DiscoveryOptions, "projectTrusted" | "homeDir">,
): Promise<LoadPromptTemplatesResult> {
	return discoverPromptTemplates([
		...(options.includeDefaults ? conventionalPaths(options, "prompts") : []),
		...localPaths(
			options.promptPaths,
			resolveResourcePath(options.cwd, undefined, options.homeDir),
			undefined,
			options.homeDir,
		),
	]);
}

export function expandPromptTemplate(text: string, templates: PromptTemplate[]): string {
	const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(text);
	if (!match) return text;
	const template = templates.find(({ name }) => name === match[1]);
	return template ? substituteArgs(template.content, parseCommandArgs(match[2] ?? "")) : text;
}
