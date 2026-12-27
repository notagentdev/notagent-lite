import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import ignore from "ignore";
import type { SourceInfo } from "../config/index.ts";
import type { DiscoveryOptions, DiscoverySnapshot, ResourcePath } from "./discovery.ts";
import {
	conventionalSkillPaths,
	directoryEntries,
	discoverResources,
	entryKind,
	localPaths,
	pathKey,
	readOptionalText,
	resolveResourcePath,
	warn,
} from "./discovery.ts";
import { parseFrontmatter, stripBom, stripFrontmatter } from "./frontmatter.ts";
import type {
	LoadSkillsFromDirOptions,
	LoadSkillsOptions,
	LoadSkillsResult,
	ResourceDiagnostic,
	Skill,
} from "./types.ts";
import { escapeXml, unescapeXml } from "./xml.ts";

const IGNORE_FILES = [".gitignore", ".ignore", ".fdignore"];
type IgnoreMatcher = ReturnType<typeof ignore>;

function posixRelative(root: string, path: string): string {
	return relative(root, path).split(sep).join("/");
}

function scopedPattern(line: string, prefix: string): string {
	if (!prefix || !line.trim() || line.startsWith("#")) return line;
	const negated = line.startsWith("!");
	const pattern = negated ? line.slice(1) : line.replace(/^\\(?=[!#])/, "");
	// Without a slash at its start or inside, a pattern applies at every depth below its file.
	const scope = /\/(?=\s*\S)/.test(pattern) ? prefix : `${prefix}/**`;
	return `${negated ? "!" : ""}${scope}/${pattern.replace(/^\//, "")}`;
}

async function addIgnoreRules(dir: string, root: string, matcher: IgnoreMatcher, diagnostics: ResourceDiagnostic[]) {
	for (const name of IGNORE_FILES) {
		const path = join(dir, name);
		if (!(await entryKind(path, diagnostics, true))?.isFile()) continue;
		const content = await readOptionalText(path, diagnostics);
		if (content === undefined) continue;
		const prefix = posixRelative(root, dir);
		matcher.add(content.split(/\r?\n/).map((line) => scopedPattern(line, prefix)));
	}
}

async function listSkillFiles(
	root: string,
	diagnostics: ResourceDiagnostic[],
	layout: ResourcePath["skillLayout"],
): Promise<string[]> {
	const files: string[] = [];
	const matcher = ignore();
	const visiting = new Set<string>();

	async function visit(dir: string): Promise<void> {
		let key: string;
		try {
			key = pathKey(await realpath(dir));
		} catch (error) {
			warn(diagnostics, dir, error);
			return;
		}
		if (visiting.has(key)) {
			warn(diagnostics, dir, "Skill directory symlink cycle");
			return;
		}
		visiting.add(key);
		await addIgnoreRules(dir, root, matcher, diagnostics);
		const entries = await directoryEntries(dir, diagnostics);
		const declared = entries.find((entry) => entry.name === "SKILL.md");
		const declaredPath = join(dir, "SKILL.md");
		const isDeclaredFile =
			declared &&
			(declared.isFile() ||
				(declared.isSymbolicLink() && (await entryKind(declaredPath, diagnostics, true))?.isFile()));
		if (isDeclaredFile && !matcher.ignores(posixRelative(root, declaredPath))) {
			files.push(declaredPath);
		} else {
			for (const entry of entries) {
				if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
				const path = join(dir, entry.name);
				const target = entry.isSymbolicLink() ? await entryKind(path, diagnostics, true) : entry;
				if (target?.isDirectory() && !matcher.ignores(`${posixRelative(root, path)}/`)) await visit(path);
				if (
					(layout === "agents" ? dir !== root : dir === root) &&
					target?.isFile() &&
					entry.name.endsWith(".md") &&
					!matcher.ignores(posixRelative(root, path))
				)
					files.push(path);
			}
		}
		visiting.delete(key);
	}

	await visit(root);
	return files;
}

/**
 * Skills written for other clients often carry plain values such as `description: Use when: the user asks`, which
 * those clients accept but YAML rejects. Quotes every top-level plain value in the frontmatter that contains `: `.
 * Returns undefined when nothing changed.
 */
function quoteColonValues(content: string): string | undefined {
	const text = stripBom(content).replace(/\r\n?/g, "\n");
	const end = text.startsWith("---") ? text.indexOf("\n---", 3) : -1;
	if (end < 0) return undefined;
	const head = text.slice(0, end);
	const quoted = head.replace(
		// A colon counts when a blank or the line end follows it, as in YAML; never across a line break.
		/^([A-Za-z0-9_-]+):[ \t]+([^\s'"[{|>&*!#][^\n]*?:(?:[ \t][^\n]*?)?)[ \t]*$/gm,
		(_, key: string, value: string) => `${key}: ${JSON.stringify(value)}`,
	);
	return quoted === head ? undefined : quoted + text.slice(end);
}

async function loadSkillFile(
	path: string,
	source: SourceInfo,
	diagnostics: ResourceDiagnostic[],
): Promise<Skill | undefined> {
	const declared = basename(path) === "SKILL.md";
	let content: string;
	try {
		content = await readFile(path, "utf8");
	} catch (error) {
		warn(diagnostics, path, error);
		return undefined;
	}
	let fields: Record<string, unknown>;
	try {
		({ frontmatter: fields } = parseFrontmatter(content));
	} catch (error) {
		const quoted = quoteColonValues(content);
		try {
			if (quoted === undefined) throw error;
			({ frontmatter: fields } = parseFrontmatter(quoted));
			warn(diagnostics, path, "frontmatter is not valid YAML; values containing ': ' were read as quoted strings");
		} catch {
			warn(diagnostics, path, error);
			return undefined;
		}
	}

	const description = fields.description;
	const described = typeof description === "string" && description.trim() !== "";
	if (!declared && !described) return undefined;
	const baseDir = dirname(path);
	const name = (typeof fields.name === "string" && fields.name) || basename(baseDir);
	if (!described) warn(diagnostics, path, "description is required");
	else if (description.length > 1024)
		warn(diagnostics, path, `description exceeds 1024 characters (${description.length})`);
	const compatibility = fields.compatibility;
	if (typeof compatibility === "string" && compatibility.length > 500)
		warn(diagnostics, path, `compatibility exceeds 500 characters (${compatibility.length})`);
	if (declared && name !== basename(baseDir) && name !== basename(await realpath(baseDir).catch(() => baseDir)))
		warn(diagnostics, path, `name "${name}" does not match parent directory "${basename(baseDir)}"`);
	if (name.length > 64) warn(diagnostics, path, `name exceeds 64 characters (${name.length})`);
	if (!/^[a-z0-9-]+$/.test(name))
		warn(diagnostics, path, "name contains invalid characters (must be lowercase a-z, 0-9, hyphens only)");
	if (name.startsWith("-") || name.endsWith("-")) warn(diagnostics, path, "name must not start or end with a hyphen");
	if (name.includes("--")) warn(diagnostics, path, "name must not contain consecutive hyphens");
	if (!described) return undefined;
	return {
		name,
		description,
		filePath: path,
		baseDir,
		sourceInfo: source,
		disableModelInvocation: fields["disable-model-invocation"] === true,
		...(fields.hooks === undefined || fields.hooks === null ? {} : { hooks: fields.hooks }),
	};
}

export function discoverSkillsSnapshot(
	paths: ResourcePath[],
	previous?: DiscoverySnapshot<Skill>,
	warnings?: readonly ResourceDiagnostic[],
) {
	return discoverResources("skill", paths, listSkillFiles, loadSkillFile, previous, warnings);
}

export async function discoverSkills(
	paths: ResourcePath[],
	warnings?: readonly ResourceDiagnostic[],
): Promise<LoadSkillsResult> {
	const { items, diagnostics } = await discoverSkillsSnapshot(paths, undefined, warnings);
	return { skills: items, diagnostics };
}

export async function loadSkills(
	options: LoadSkillsOptions & Pick<DiscoveryOptions, "projectTrusted" | "homeDir">,
): Promise<LoadSkillsResult> {
	const warnings: ResourceDiagnostic[] = [];
	const defaults = options.includeDefaults ? await conventionalSkillPaths(options, warnings) : [];
	return discoverSkills(
		[
			...defaults,
			...localPaths(
				options.skillPaths,
				resolveResourcePath(options.cwd, undefined, options.homeDir),
				undefined,
				options.homeDir,
			),
		],
		warnings,
	);
}

export function loadSkillsFromDir({ dir, source }: LoadSkillsFromDirOptions): Promise<LoadSkillsResult> {
	const scope = source === "user" || source === "project" ? source : "temporary";
	return discoverSkills([
		{
			path: resolveResourcePath(dir),
			metadata: { source: scope !== "temporary" || source === "path" ? "local" : source, scope, origin: "top-level" },
			optional: true,
		},
	]);
}

export function formatSkillsForPrompt(
	skills: Skill[],
	reader: "read" | "bash" | "powershell" | "indirect" = "read",
): string {
	const visible = skills.filter((skill) => !skill.disableModelInvocation);
	if (visible.length === 0) return "";
	const tool = { read: " with the read tool", bash: " with bash", powershell: " with PowerShell", indirect: "" }[
		reader
	];
	return [
		"\n\nThe following skills provide specialized instructions for specific tasks.",
		`- Trigger: if the user names a skill, or the task clearly matches a skill's description in the list, load its file${tool} before doing the work it covers. When several apply, choose the minimal set that covers the request.`,
		"- Do not load a skill that is merely related to the task, and do not load skills to browse them.",
		"- If a skill's instructions are already present in this conversation, apply them without reloading.",
		"- Missing or blocked: if a named skill is not in the list or cannot be loaded, say so briefly and continue with the best fallback.",
		"Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
		"",
		"<available_skills>",
		...visible.map(({ name, description, filePath }) =>
			[
				"  <skill>",
				`    <name>${escapeXml(name)}</name>`,
				`    <description>${escapeXml(description)}</description>`,
				`    <location>${escapeXml(filePath)}</location>`,
				"  </skill>",
			].join("\n"),
		),
		"</available_skills>",
	].join("\n");
}

export interface ParsedSkillBlock {
	name: string;
	location: string;
	content: string;
	userMessage: string | undefined;
}

/** Reads a message of `expandSkillCommand`. The text of the skill can contain a closing tag, so the last one counts. */
export function parseSkillBlock(text: string): ParsedSkillBlock | null {
	const match = /^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*)\n<\/skill>(?:\n\n([\s\S]+))?$/.exec(text);
	const [, name, location, content, userMessage] = match ?? [];
	if (name === undefined || location === undefined || content === undefined) return null;
	return {
		name: unescapeXml(name),
		location: unescapeXml(location),
		content,
		userMessage: userMessage?.trim() || undefined,
	};
}

export async function expandSkillCommand(text: string, skills: Skill[]): Promise<string> {
	const [, name, args] = /^\/skill:(\S+)(?:\s+([\s\S]*))?$/.exec(text) ?? [];
	if (name === undefined) return text;
	const skill = skills.find((item) => item.name === name);
	if (!skill) return text;

	const body = stripFrontmatter(await readFile(skill.filePath, "utf8")).trim();
	const block = `<skill name="${escapeXml(name)}" location="${escapeXml(skill.filePath)}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
	const message = args?.trim();
	return message ? `${block}\n\n${message}` : block;
}
