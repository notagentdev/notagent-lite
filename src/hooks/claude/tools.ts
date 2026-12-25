import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import ignore from "ignore";
import { isObject } from "../load.ts";
import { matchesCommand, matchesToolName, parseRule } from "./match.ts";

type Input = Record<string, unknown>;

/** Claude Code names of the built-in tools. A matcher can use these or our own names. */
const NAMES: Readonly<Record<string, string>> = {
	bash: "Bash",
	powershell: "PowerShell",
	read: "Read",
	edit: "Edit",
	write: "Write",
	find: "Glob",
	grep: "Grep",
	ls: "LS",
	task_output: "TaskOutput",
	task_stop: "TaskStop",
};

export function claudeToolName(name: string): string {
	return Object.hasOwn(NAMES, name) ? (NAMES[name] ?? name) : name;
}

/** Every name that a matcher may use for a tool. */
export function toolSubjects(name: string): string[] {
	const claude = claudeToolName(name);
	return [...new Set([claude, name, ...(name === "edit" ? ["MultiEdit"] : [])])];
}

function absolutePath(path: string, cwd: string): string {
	if (path.startsWith("file://")) return fileURLToPath(path);
	if (path === "~") return homedir();
	if (path.startsWith("~/") || path.startsWith("~\\")) return join(homedir(), path.slice(2));
	return isAbsolute(path) ? path : resolve(cwd, path);
}

/** Copies the listed fields under their Claude Code names and keeps every other field. */
function rename(input: Input, names: Readonly<Record<string, string>>): Input {
	return Object.fromEntries(Object.entries(input).map(([key, value]) => [names[key] ?? key, value]));
}

function reversed(names: Readonly<Record<string, string>>): Record<string, string> {
	return Object.fromEntries(Object.entries(names).map(([ours, claude]) => [claude, ours]));
}

const FILE_FIELDS = { path: "file_path" };
const GREP_FIELDS = { ignoreCase: "-i", context: "-C", limit: "head_limit" };

const isEdit = (value: unknown): value is { oldText: string; newText: string } =>
	isObject(value) && typeof value.oldText === "string" && typeof value.newText === "string";
const isClaudeEdit = (value: unknown): value is { old_string: string; new_string: string } =>
	isObject(value) && typeof value.old_string === "string" && typeof value.new_string === "string";

/** The arguments of a tool call in the shape that Claude Code gives its own tool. */
export function toClaudeInput(tool: string, args: unknown, cwd: string): Input {
	const input: Input = isObject(args) ? { ...args } : {};
	switch (tool) {
		case "bash":
		case "powershell":
			if (typeof input.timeout === "number") input.timeout = Math.round(input.timeout * 1000);
			return input;
		case "read":
		case "write":
		case "edit": {
			const renamed = rename(input, FILE_FIELDS);
			if (typeof renamed.file_path === "string") renamed.file_path = absolutePath(renamed.file_path, cwd);
			if (tool !== "edit") return renamed;
			const { edits: raw, ...rest } = renamed;
			const edits = Array.isArray(raw) ? raw.filter(isEdit) : [];
			return {
				...rest,
				old_string: edits.map(({ oldText }) => oldText).join("\n"),
				new_string: edits.map(({ newText }) => newText).join("\n"),
				replace_all: false,
				...(edits.length > 1
					? { edits: edits.map(({ oldText, newText }) => ({ old_string: oldText, new_string: newText })) }
					: {}),
			};
		}
		case "grep":
			return { ...rename(input, GREP_FIELDS), output_mode: "content" };
		default:
			return input;
	}
}

/** The reverse of {@link toClaudeInput}, for an input that a hook returned. */
export function fromClaudeInput(tool: string, updated: Readonly<Input>): Input {
	const input: Input = { ...updated };
	switch (tool) {
		case "bash":
		case "powershell":
			if (typeof input.timeout === "number") input.timeout = input.timeout / 1000;
			return input;
		case "read":
		case "write":
			return rename(input, reversed(FILE_FIELDS));
		case "edit": {
			delete input.replace_all;
			const { old_string, new_string, edits, ...rest } = rename(input, reversed(FILE_FIELDS));
			const single = { old_string, new_string };
			const list = Array.isArray(edits) && edits.every(isClaudeEdit) ? edits : isClaudeEdit(single) ? [single] : [];
			return {
				...rest,
				edits: list.map((edit) => ({ oldText: edit.old_string, newText: edit.new_string })),
			};
		}
		case "grep":
			delete input.output_mode;
			delete input.multiline;
			return rename(input, reversed(GREP_FIELDS));
		default:
			return input;
	}
}

type Content = readonly (TextContent | ImageContent)[];

export function contentText(content: Content): string {
	return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

/** Text as a string; anything with an image as content blocks in the shape of the Claude API. */
export function toolResultContent(content: Content): unknown {
	if (content.every((part) => part.type === "text")) return contentText(content);
	return content.map((part) =>
		part.type === "text"
			? { type: "text", text: part.text }
			: { type: "image", source: { type: "base64", media_type: part.mimeType, data: part.data } },
	);
}

/** The result of a successful call in the output shape of the Claude Code tool. */
export function toClaudeResponse(
	tool: string,
	args: unknown,
	result: { content: Content; details?: unknown; structuredContent?: unknown },
	cwd: string,
): unknown {
	const input = toClaudeInput(tool, args, cwd);
	const text = contentText(result.content);
	switch (tool) {
		case "bash":
		case "powershell": {
			const structured = isObject(result.structuredContent) ? result.structuredContent : {};
			const changes = isObject(result.details) ? fileChanges(result.details.fileChanges) : undefined;
			return {
				// Our shells return one combined stream.
				stdout: typeof structured.output === "string" ? structured.output : text,
				stderr: "",
				interrupted: false,
				isImage: false,
				...(changes ? { bashEditDiff: changes } : {}),
			};
		}
		case "write":
			return { filePath: input.file_path, content: input.content };
		case "edit":
			return {
				filePath: input.file_path,
				oldString: input.old_string,
				newString: input.new_string,
				replaceAll: false,
			};
		case "read":
			return result.content.some((part) => part.type === "image")
				? { type: "image", file: { filePath: input.file_path } }
				: { type: "text", file: { filePath: input.file_path, content: text } };
		case "find":
			return { filenames: text.split("\n").filter(Boolean) };
		case "grep":
			return { mode: "content", content: text };
		default:
			return toolResultContent(result.content);
	}
}

/** The paths that a shell command changed, taken from the details that the shell tools record. */
function fileChanges(value: unknown): Input | undefined {
	if (!isObject(value) || !Array.isArray(value.files)) return undefined;
	const files = value.files
		.filter(isObject)
		.flatMap((file) => (typeof file.path === "string" ? [{ path: file.path, status: file.status }] : []));
	if (!files.length) return undefined;
	const created = files.filter(({ status }) => status === "created").map(({ path }) => path);
	const deleted = files.filter(({ status }) => status === "deleted").map(({ path }) => path);
	return {
		changedFiles: files.map(({ path }) => path),
		...(created.length ? { createdFiles: created } : {}),
		...(deleted.length ? { deletedFiles: deleted } : {}),
		...(typeof value.moreFiles === "number" ? { moreFiles: value.moreFiles } : {}),
	};
}

/** Content for the model from an `updatedToolOutput`. Undefined when the value does not fit the tool. */
export function fromClaudeResponse(tool: string, value: unknown): (TextContent | ImageContent)[] | undefined {
	const text = (content: string): TextContent[] => [{ type: "text", text: content }];
	if (typeof value === "string") return text(value);
	if (Array.isArray(value)) {
		const blocks: (TextContent | ImageContent)[] = [];
		for (const block of value) {
			if (isObject(block) && block.type === "text" && typeof block.text === "string")
				blocks.push({ type: "text", text: block.text });
			else if (
				isObject(block) &&
				block.type === "image" &&
				isObject(block.source) &&
				typeof block.source.data === "string" &&
				typeof block.source.media_type === "string"
			)
				blocks.push({ type: "image", data: block.source.data, mimeType: block.source.media_type });
			else return undefined;
		}
		return blocks;
	}
	if (!isObject(value)) return undefined;
	if (tool === "bash" || tool === "powershell") {
		if (typeof value.stdout !== "string") return undefined;
		const stderr = typeof value.stderr === "string" ? value.stderr : "";
		return text([value.stdout, stderr].filter(Boolean).join("\n") || "(no output)");
	}
	if (tool === "read" && isObject(value.file) && typeof value.file.content === "string")
		return text(value.file.content);
	if (tool === "grep" && typeof value.content === "string") return text(value.content);
	if (tool === "find" && Array.isArray(value.filenames)) return text(value.filenames.join("\n"));
	return undefined;
}

function posixPath(path: string): string {
	const slashes = sep === "\\" ? path.replaceAll("\\", "/") : path;
	return slashes.replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`);
}

/** Whether a gitignore-like path pattern of a permission rule selects a file. */
export function matchesPath(pattern: string, file: string, cwd: string, anchor: string): boolean {
	let base = cwd;
	let rest = pattern;
	if (pattern.startsWith("//")) {
		base = "/";
		rest = pattern.slice(1);
	} else if (pattern.startsWith("~/")) {
		base = homedir();
		rest = pattern.slice(1);
	} else if (pattern.startsWith("/")) base = anchor;
	else rest = pattern.replace(/^\.\//, "/");
	const path = base === "/" ? posixPath(file).replace(/^\/+/, "") : posixPath(relative(base, file));
	if (!path || path === ".." || path.startsWith("../") || path.startsWith("/")) return false;
	// `src/**` selects only the directory in the working directory, as gitignore does for a pattern with a slash.
	return ignore().add(rest).ignores(path);
}

/** Whether the `if` rule of a hook selects a tool call. The input has Claude Code field names. */
export function matchesCondition(rule: string, tool: string, input: Input, cwd: string, anchor: string): boolean {
	const parsed = parseRule(rule);
	if (!parsed || !matchesToolName(parsed, toolSubjects(tool))) return false;
	const { specifier } = parsed;
	if (specifier === undefined) return true;
	switch (tool) {
		case "bash":
		case "powershell":
			return typeof input.command !== "string" || matchesCommand(specifier, input.command, tool);
		case "read":
		case "write":
		case "edit":
			return typeof input.file_path === "string" && matchesPath(specifier, input.file_path, cwd, anchor);
		case "grep":
		case "find":
			return typeof input.pattern === "string" && matchesPattern(specifier, input.pattern);
		default:
			return false;
	}
}

function matchesPattern(specifier: string, value: string): boolean {
	return specifier === value || (specifier.includes("*") && matchesToolName({ tool: specifier }, [value]));
}
