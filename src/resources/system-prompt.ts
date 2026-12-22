import { getSystemMessageText } from "@earendil-works/pi-ai";
import { CACHEABLE_TEXT_LENGTH } from "../prompt-cache/index.ts";
import { formatSkillsForPrompt } from "./skills.ts";
import type {
	BuildSystemPromptOptions,
	NormalizedBuildSystemPromptOptions,
	SystemPromptModel,
	SystemPromptSections,
} from "./types.ts";
import { escapeXml } from "./xml.ts";

export interface SystemPromptOptions extends BuildSystemPromptOptions {
	/** Date at session startup or reload, formatted by the caller (for example, YYYY-MM-DD). */
	date?: string;
}

export function normalizeBuildSystemPromptOptions(
	options: SystemPromptOptions,
): NormalizedBuildSystemPromptOptions & Pick<SystemPromptOptions, "date"> {
	return {
		...options,
		selectedTools: [...(options.selectedTools ?? ["read", "bash", "edit", "write"])],
		hiddenTools: [...(options.hiddenTools ?? [])],
		toolSnippets: { ...options.toolSnippets },
		toolGuidelines: Object.fromEntries(
			Object.entries(options.toolGuidelines ?? {}).map(([name, rules]) => [name, [...rules]]),
		),
		promptGuidelines: [...(options.promptGuidelines ?? [])],
		appendSystemPrompt: options.appendSystemPrompt ?? "",
		sections: { ...options.sections },
		model: options.model ? { ...options.model } : undefined,
		contextFiles: (options.contextFiles ?? []).map((file) => ({ ...file })),
		skills: (options.skills ?? []).map((skill) => ({ ...skill, sourceInfo: { ...skill.sourceInfo } })),
	};
}

function buildRules(tools: string[], guidelines: Record<string, string[]>, extra: string[], compact?: boolean): string {
	const rules: string[] = [];
	const bash = tools.includes("bash");
	const powershell = tools.includes("powershell");
	if ((bash || powershell) && !tools.some((tool) => tool === "grep" || tool === "find" || tool === "ls")) {
		if (bash && powershell)
			rules.push("Use bash or PowerShell for file operations like listing, searching, and finding files");
		else if (powershell) rules.push("Use PowerShell for file operations like listing, searching, and finding files");
		else rules.push("Use bash for file operations like ls, rg, find");
	}
	for (const tool of tools) {
		if (Object.hasOwn(guidelines, tool)) rules.push(...(guidelines[tool] ?? []));
	}
	rules.push(
		...extra,
		...(compact
			? ["Be concise. Show paths clearly. Batch independent calls. Await needed results."]
			: ["Be concise in your responses", "Show file paths clearly when working with files"]),
	);
	return [...new Set(rules.map((rule) => rule.trim()).filter(Boolean))].map((rule) => `- ${rule}`).join("\n");
}

/**
 * Names the model the request goes to. Some models reason far less on agent turns when the prompt
 * does not name them (pi measured this for Qwen4 35B A3B).
 */
function renderModel({ id, name, provider }: SystemPromptModel): string {
	const details = name === id ? `provider: ${provider}` : `id: ${id}, provider: ${provider}`;
	return `You are powered by the model ${name} (${details}).`;
}

export function buildSystemPromptSections(input: SystemPromptOptions): SystemPromptSections {
	const options = normalizeBuildSystemPromptOptions(input);
	const tools = options.selectedTools.filter((tool) => !options.hiddenTools.includes(tool));
	const sections: SystemPromptSections = {
		preamble:
			options.customPrompt ||
			"You are a coding assistant running inside notagent-lite, a coding agent harness. Help users inspect files, run commands, and modify code.",
	};

	if (!options.customPrompt) {
		const described = tools.filter((tool) => Object.hasOwn(options.toolSnippets, tool) && options.toolSnippets[tool]);
		const list = described.map((tool) => `- ${tool}: ${options.toolSnippets[tool]}`).join("\n");
		sections.tools = `${list || "(none)"}\n\nAdditional tools may be available.`;
		sections.rules = buildRules(tools, options.toolGuidelines, options.promptGuidelines);
	}
	if (options.appendSystemPrompt) sections.addendum = options.appendSystemPrompt;
	if (options.contextFiles.length) {
		sections.project_context = [
			"Project-specific instructions and guidelines:",
			...options.contextFiles.map(
				({ path, content }) => `<project_instructions path="${escapeXml(path)}">\n${content}\n</project_instructions>`,
			),
		].join("\n\n");
	}

	const readers = ["read", "bash", "powershell"] as const;
	const reader =
		readers.find((tool) => tools.includes(tool)) ??
		(readers.some((tool) => options.selectedTools.includes(tool)) ? "indirect" : undefined);
	if (reader) {
		const skills = formatSkillsForPrompt(options.skills, reader).trim();
		if (skills) sections.skills = skills;
	}

	if (options.model) sections.model = renderModel(options.model);
	if (options.date) sections.date = options.date;
	sections.cwd = options.cwd.replaceAll("\\", "/");
	for (const [name, content] of Object.entries(options.sections)) {
		if (name === "preamble" || !/^[a-z][a-z0-9_-]*$/.test(name)) {
			throw new Error(`Invalid system prompt section name: ${name}`);
		}
		if (content) sections[name] = content;
	}

	// Only change the built-in text when unchanged sections already qualify for caching.
	// Tool declarations have their own breakpoint and keep their original wording.
	if (options.compactPrompt && !options.customPrompt) {
		const fixedLength = Object.entries(sections).reduce(
			// The model section changes with a model switch, which must not switch the wording.
			(n, [name, content]) => (name === "rules" || name === "preamble" || name === "model" ? n : n + content.length),
			0,
		);
		if (fixedLength >= CACHEABLE_TEXT_LENGTH) {
			sections.preamble = "You are a notagent-lite coding assistant. Help inspect files, run commands and modify code.";
			if (!options.sections.rules && sections.rules) {
				const rules = buildRules(tools, options.toolGuidelines, options.promptGuidelines, true);
				if (rules.length <= sections.rules.length) sections.rules = rules;
			}
		}
	}

	return Object.fromEntries(
		Object.entries(sections).map(([name, content]) => [
			name,
			name === "preamble" ? content : `<${name}>\n${content}\n</${name}>`,
		]),
	);
}

export function buildSystemPromptState(options: SystemPromptOptions): {
	content: string;
	sections?: SystemPromptSections;
} {
	if (options.forceSystemPrompt !== undefined) return { content: options.forceSystemPrompt };
	return { content: "", sections: buildSystemPromptSections(options) };
}

export function buildSystemPrompt(options: SystemPromptOptions): string {
	return getSystemMessageText({ role: "system", ...buildSystemPromptState(options), timestamp: 0 });
}

export function diffSystemPromptSections(
	previous: Record<string, string | null>,
	current: SystemPromptSections,
): Record<string, string | null> | undefined {
	const patch = new Map<string, string | null>();
	for (const [name, content] of Object.entries(current)) {
		if (previous[name] !== content) patch.set(name, content);
	}
	for (const name of Object.keys(previous)) {
		if (!Object.hasOwn(current, name)) patch.set(name, null);
	}
	return patch.size ? Object.fromEntries(patch) : undefined;
}
