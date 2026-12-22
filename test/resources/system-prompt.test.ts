import { expect, test, vi } from "vitest";
import { CACHEABLE_TEXT_LENGTH } from "../../src/prompt-cache/index.ts";
import {
	buildSystemPrompt,
	buildSystemPromptSections,
	buildSystemPromptState,
	diffSystemPromptSections,
	normalizeBuildSystemPromptOptions,
} from "../../src/resources/index.ts";
import type { Skill } from "../../src/resources/types.ts";

const skill: Skill = {
	name: "format",
	description: "Format files",
	filePath: "/repo/skills/format/SKILL.md",
	baseDir: "/repo/skills/format",
	sourceInfo: { path: "/repo/skills/format/SKILL.md", source: "local", origin: "top-level", scope: "project" },
	disableModelInvocation: false,
};

test("The default prompt orders sections and preserves the tool and guideline order", () => {
	const sections = buildSystemPromptSections({
		cwd: "/repo",
		date: "2026-04-05",
		selectedTools: ["powershell", "read", "grep"],
		toolSnippets: { read: "Read", grep: "Search", powershell: "Execute PowerShell commands", bash: "Execute Bash" },
		toolGuidelines: { read: ["Read before editing", "Prefer existing paths"], powershell: ["Prefer existing paths"] },
		promptGuidelines: [" Read before editing ", "Use the viewport"],
		appendSystemPrompt: "Addendum",
		skills: [skill],
		contextFiles: [
			{ path: "/root/AGENTS.md", content: "Ancestor" },
			{ path: "/repo/AGENTS.md", content: "Leaf" },
		],
		sections: { custom_notice: "Custom" },
	});
	expect(Object.keys(sections)).toEqual([
		"preamble",
		"tools",
		"rules",
		"addendum",
		"project_context",
		"skills",
		"date",
		"cwd",
		"custom_notice",
	]);
	expect(sections.preamble).toContain("inside notagent-lite");
	expect(sections.tools).toBe(
		"<tools>\n- powershell: Execute PowerShell commands\n- read: Read\n- grep: Search\n\nAdditional tools may be available.\n</tools>",
	);
	expect(sections.rules).toBe(
		"<rules>\n- Prefer existing paths\n- Read before editing\n- Use the viewport\n- Be concise in your responses\n- Show file paths clearly when working with files\n</rules>",
	);
	expect(sections.project_context).toContain(
		'<project_instructions path="/root/AGENTS.md">\nAncestor\n</project_instructions>\n\n<project_instructions path="/repo/AGENTS.md">\nLeaf',
	);
	expect(sections.skills).toContain("load its file with the read tool before");
	expect(sections.date).toBe("<date>\n2026-04-05\n</date>");
	expect(sections.docs).toBeUndefined();
});

test.each([
	{ selected: ["bash"], hidden: [], hint: "load its file with bash before", rule: "Use bash for file operations" },
	{
		selected: ["powershell"],
		hidden: [],
		hint: "load its file with PowerShell before",
		rule: "Use PowerShell for file operations",
	},
	{
		selected: ["read", "bash"],
		hidden: ["read", "bash"],
		hint: "load its file before doing the work",
		rule: undefined,
	},
	{ selected: ["grep"], hidden: [], hint: undefined, rule: undefined },
	{ selected: [], hidden: [], hint: undefined, rule: undefined },
])(
	"Skills and rules describe the file-reading capabilities of $selected with $hidden hidden",
	({ selected, hidden, hint, rule }) => {
		const sections = buildSystemPromptSections({
			cwd: "C:\\repo",
			selectedTools: selected,
			hiddenTools: hidden,
			toolSnippets: { bash: "Shell", powershell: "Shell", read: "Read" },
			toolGuidelines: { read: ["Read-only rule"], bash: ["Bash-only rule"] },
			skills: [skill],
		});
		if (hint) expect(sections.skills).toContain(hint);
		else expect(sections.skills).toBeUndefined();
		if (rule) expect(sections.rules).toContain(rule);
		else expect(sections.rules).not.toContain("file operations");
		if (hidden.length) {
			expect(sections.tools).toContain("(none)");
			expect(sections.rules).not.toContain("Bash-only rule");
			expect(sections.rules).not.toContain("Read-only rule");
		}
		expect(sections.cwd).toBe("<cwd>\nC:/repo\n</cwd>");
	},
);

test("Custom prompts replace the default prefix, while forced prompts replace the entire prompt verbatim", () => {
	expect(buildSystemPrompt({ cwd: "/repo", customPrompt: "Custom", appendSystemPrompt: "Append" })).toBe(
		"Custom\n\n<addendum>\nAppend\n</addendum>\n\n<cwd>\n/repo\n</cwd>",
	);
	expect(buildSystemPrompt({ cwd: "/repo", forceSystemPrompt: " Forced\n", date: "2026-04-05" })).toBe(" Forced\n");
	expect(buildSystemPromptState({ cwd: "/repo", forceSystemPrompt: "" })).toEqual({ content: "" });
	expect(() => buildSystemPrompt({ cwd: "/repo", sections: { "bad>": "Broken" } })).toThrow(
		"Invalid system prompt section name",
	);
});

test("The same options render byte-identically without accessing the clock even when date is omitted", () => {
	const options = { cwd: "/repo", date: "2026-04-05", appendSystemPrompt: "Append", skills: [skill] };
	const workingBytes = Buffer.from(buildSystemPrompt(options));
	const noDate = buildSystemPrompt({ cwd: "/repo" });
	const clock = vi.spyOn(globalThis, "Date").mockImplementation(() => {
		throw new Error("Unexpected clock access");
	});
	const now = vi.spyOn(Date, "now").mockImplementation(() => {
		throw new Error("Unexpected clock access");
	});
	let rendered: Buffer;
	let renderedWithoutDate: string;
	try {
		rendered = Buffer.from(buildSystemPrompt(structuredClone(options)));
		renderedWithoutDate = buildSystemPrompt({ cwd: "/repo" });
	} finally {
		now.mockRestore();
		clock.mockRestore();
	}
	expect(rendered.equals(workingBytes)).toBe(true);
	expect(renderedWithoutDate).toBe(noDate);
	expect(noDate).not.toContain("<date>");
});

test("Normalized options are safe to edit and section diffs report changed and removed sections", () => {
	const options = { cwd: "/repo", date: "2026-04-05", toolGuidelines: { read: ["Keep"] }, skills: [skill] };
	const normalized = normalizeBuildSystemPromptOptions(options);
	normalized.toolGuidelines.read?.push("New");
	const editable = normalized.skills[0];
	if (editable) editable.sourceInfo.source = "extension";
	expect(options.toolGuidelines.read).toEqual(["Keep"]);
	expect(skill.sourceInfo.source).toBe("local");
	expect(normalized.date).toBe(options.date);
	expect(normalized.selectedTools).toEqual(["read", "bash", "edit", "write"]);
	expect(
		diffSystemPromptSections(
			{ cwd: "old", addendum: "remove", tools: "same" },
			{ cwd: "new", tools: "same", date: "add" },
		),
	).toEqual({ cwd: "new", date: "add", addendum: null });
	expect(diffSystemPromptSections({ cwd: "same" }, { cwd: "same" })).toBeUndefined();
});

test("Compact prompts preserve custom instructions, extension rules and exact overrides", () => {
	const options = {
		cwd: "/repo",
		appendSystemPrompt: " custom \n bytes ",
		contextFiles: [{ path: "/repo/AGENTS.md", content: " Directives\nverbatim." }],
		promptGuidelines: ["Preserve this extension rule."],
	};
	options.contextFiles.push({ path: "/repo/architecture", content: "Project instruction. ".repeat(900) });
	const before = buildSystemPromptSections(options);
	const diet = { ...options, compactPrompt: true };
	const after = buildSystemPromptSections(diet);
	expect(after.rules).toContain("Batch independent calls");
	expect(after.project_context).toBe(before.project_context);
	expect(after.addendum).toBe(before.addendum);
	expect(after.rules).toContain("Preserve this extension rule.");
	expect(buildSystemPrompt({ ...diet, customPrompt: "Custom" })).toBe(
		buildSystemPrompt({ ...options, customPrompt: "Custom" }),
	);
	expect(buildSystemPrompt({ ...diet, forceSystemPrompt: "\nExact.\n" })).toBe("\nExact.\n");
});

test("A model switch never switches compact prompts to the other wording", () => {
	const fixed = (sections: Record<string, string>) =>
		Object.entries(sections).reduce(
			(n, [name, content]) => (name === "rules" || name === "preamble" ? n : n + content.length),
			0,
		);
	const short = { id: "a", name: "a", provider: "p" };
	const long = { id: "a-very-long-model-identifier", name: "A Very Long Model Name", provider: "a-long-provider" };
	const base = { cwd: "/repo", compactPrompt: true, sections: { notes: "" }, model: short };
	// With the short model's section the fixed sections stay one character below the caching threshold, so a
	// longer model section would cross it if it counted.
	const gap = CACHEABLE_TEXT_LENGTH - 1 - fixed(buildSystemPromptSections(base));
	const options = { ...base, sections: { notes: "x".repeat(gap) } };
	const before = buildSystemPromptSections(options);
	const after = buildSystemPromptSections({ ...options, model: long });
	expect(after.preamble).toBe(before.preamble);
	expect(after.rules).toBe(before.rules);
	expect(diffSystemPromptSections(before, after)).toEqual({ model: after.model });
});
