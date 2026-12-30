import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Container, getKeybindings, setKeybindings, Text, TuiMainScreen } from "@notagent-lite/tui";
import { expect, it, vi } from "vitest";
import * as entry from "../../src/index.ts";
import { resolveShellBackend } from "../../src/tools/index.ts";
import {
	AppKeybindingsManager,
	createBuiltinTheme,
	getActiveTheme,
	liveTheme,
	setActiveTheme,
} from "../../src/ui/index.ts";
import { posixOnly } from "../platform.ts";
import { TestTerminal } from "../ui/helpers.ts";

function tableNames(markdown: string): string[] {
	return [...markdown.matchAll(/^\| `([\w]+)` \|/gm)].map((match) => match[1] ?? "");
}

function hasExport(name: string): boolean {
	return Object.entries(entry).some(([key, value]) => key === name && value !== undefined);
}

it("exports every example import and records the status of the full pi runtime surface", async () => {
	const [audit, doc] = await Promise.all([
		readFile(new URL("../../docs/audit/03-extension-surface.md", import.meta.url), "utf8"),
		readFile(new URL("../../COMPATIBILITY.md", import.meta.url), "utf8"),
	]);
	const root = audit.split("## Runtime exports of the coding-agent root")[1];
	const [examples, guide] = root?.split(/^### /m).slice(1) ?? [];
	const exampleNames = tableNames(examples ?? "");
	const guideNames = tableNames(guide ?? "");
	const auditedNames = tableNames(root ?? "");
	// Pi 1.12.0 adds one runtime export relative to the archived 1.6.0 audit.
	const allNames = [...auditedNames, "SHELL_COMMAND_ENV_VAR"];
	const rows = [...doc.matchAll(/^\| `(\w+)` \| (same|adapter \(difference: .+\)|not available \(.+\)) \|$/gm)];
	const status = new Map(rows.map(([, name, value]) => [name, value]));
	expect(exampleNames).toHaveLength(33);
	expect(guideNames).toHaveLength(20);
	expect(auditedNames).toHaveLength(157);
	expect(allNames).toHaveLength(158);
	expect(rows).toHaveLength(allNames.length);
	expect([...status.keys()].sort()).toEqual([...allNames].sort());
	expect(exampleNames.filter((name) => !hasExport(name))).toEqual([]);
	expect(guideNames.filter((name) => !hasExport(name) && !status.get(name)?.startsWith("not available"))).toEqual([]);
	expect(allNames.filter((name) => hasExport(name) === status.get(name)?.startsWith("not available"))).toEqual([]);
});

it("delegates every public theme member to the active theme after a switch", () => {
	type ThemeInstance = InstanceType<typeof entry.Theme>;
	type PublicTheme = Pick<ThemeInstance, keyof ThemeInstance>;
	const members = {
		name: (theme) => theme.name,
		sourcePath: (theme) => theme.sourcePath,
		sourceInfo: (theme) => theme.sourceInfo,
		appearance: (theme) => theme.appearance,
		colors: (theme) => theme.colors,
		style: (theme) => theme.style("styled", { fg: "accent", bold: true }),
		fg: (theme) => theme.fg("accent", "foreground"),
		bg: (theme) => theme.bg("selectedBg", "background"),
		bold: (theme) => theme.bold("bold"),
		italic: (theme) => theme.italic("italic"),
		underline: (theme) => theme.underline("underline"),
		inverse: (theme) => theme.inverse("inverse"),
		strikethrough: (theme) => theme.strikethrough("strikethrough"),
		getFgAnsi: (theme) => theme.getFgAnsi("accent"),
		getBgAnsi: (theme) => theme.getBgAnsi("selectedBg"),
		getColorMode: (theme) => theme.getColorMode(),
		getRgb: (theme) => theme.getRgb("accent"),
		getThinkingBorderColor: (theme) => theme.getThinkingBorderColor("high")("thinking"),
		getBashModeBorderColor: (theme) => theme.getBashModeBorderColor()("bash"),
	} satisfies { [Key in keyof PublicTheme]-?: (theme: PublicTheme) => unknown };
	const dark = createBuiltinTheme("dark", "truecolor");
	const light = createBuiltinTheme("light", "256color", { sourcePath: "light.json" });
	// TypeScript's private members still have ordinary names on the runtime instance.
	const implementationMembers = new Set(["constructor", "mode", "ansi", "concrete", "tokenAnsi"]);
	const publicMembers = [
		...Object.getOwnPropertyNames(dark),
		...Object.getOwnPropertyNames(entry.Theme.prototype),
	].filter((name) => !implementationMembers.has(name));
	expect(Object.keys(members).sort()).toEqual(publicMembers.sort());

	const previous = getActiveTheme();
	try {
		setActiveTheme(dark);
		const { fg } = liveTheme;
		for (const [name, read] of Object.entries(members)) {
			expect(read(liveTheme), name).toEqual(read(dark));
		}
		setActiveTheme(light);
		const sourceInfo = entry.createSyntheticSourceInfo("light.json", { source: "fixture" });
		liveTheme.sourceInfo = sourceInfo;
		expect(light.sourceInfo).toBe(sourceInfo);
		expect(dark.sourceInfo).toBeUndefined();
		expect(fg("accent", "captured")).toBe(light.fg("accent", "captured"));
		for (const [name, read] of Object.entries(members)) {
			expect(read(liveTheme), name).toEqual(read(light));
		}
	} finally {
		setActiveTheme(previous);
	}
});

it("keeps theme colors and key hints linked to the active theme", () => {
	const previous = getActiveTheme();
	const previousKeys = getKeybindings();
	const light = createBuiltinTheme("light", "truecolor");
	const markdown = entry.getMarkdownTheme();
	const select = entry.getSelectListTheme();
	const settings = entry.getSettingsListTheme();
	const editor = entry.getEditorTheme();
	const border = new entry.DynamicBorder();
	try {
		expect(previous.name).toBe("dark");
		expect(markdown.heading("heading")).toBe(previous.fg("mdHeading", "heading"));
		setActiveTheme(light);
		setKeybindings(
			new AppKeybindingsManager({ platform: { os: process.platform, wsl: false }, readUserConfig: () => undefined }),
		);
		expect(markdown.heading("heading")).toBe(light.fg("mdHeading", "heading"));
		expect(select.selectedText("selection")).toBe(light.fg("accent", "selection"));
		expect(settings.cursor).toBe(light.fg("accent", "→ "));
		expect(editor.borderColor("rule")).toBe(light.fg("borderMuted", "rule"));
		expect(border.render(0)).toEqual([light.fg("border", "─")]);
		expect(new entry.DynamicBorder((text) => `[${text}]`).render(2)).toEqual(["[──]"]);
		expect(entry.highlightCode("some code")).toEqual([light.fg("mdCodeBlock", "some code")]);
		const cancel = entry.keyText("tui.select.cancel");
		expect(cancel).toContain("escape");
		expect(entry.keyHint("tui.select.cancel", "cancel")).toBe(light.fg("dim", cancel) + light.fg("muted", " cancel"));
		expect(entry.rawKeyHint("enter", "confirm")).toBe(light.fg("dim", "enter") + light.fg("muted", " confirm"));
	} finally {
		setKeybindings(previousKeys);
		setActiveTheme(previous);
	}
});

it("uses the active theme in a cancellable loader and retains the container API", () => {
	const tui = new TuiMainScreen(new TestTerminal());
	const previous = getActiveTheme();
	const light = createBuiltinTheme("light", "truecolor");
	const publicTheme: entry.Theme = light;
	setActiveTheme(light);
	const loader = new entry.BorderedLoader(tui, "Loading");
	const persistent = new entry.BorderedLoader(tui, publicTheme, "Waiting", { cancellable: false });
	try {
		expect(loader).toBeInstanceOf(Container);
		expect(loader.render(14)[0]).toBe(light.fg("border", "─".repeat(14)));
		const child = new Text("Added child");
		loader.addChild(child);
		expect(loader.children).toContain(child);
		const abort = vi.fn();
		loader.onAbort = abort;
		loader.handleInput("\x1b");
		persistent.handleInput("\x1b");
		expect(loader.signal.aborted).toBe(true);
		expect(abort).toHaveBeenCalledOnce();
		expect(persistent.signal.aborted).toBe(false);
	} finally {
		persistent.dispose();
		loader.dispose();
		setActiveTheme(previous);
	}
});

posixOnly("runs real Bash printf commands").test(
	"creates a synchronous bash tool that discovers a real backend on execution",
	async () => {
		const tool = entry.createBashTool(process.cwd());
		expect(tool.description).toContain("a shell command");
		const results = await Promise.all([
			tool.execute("bash-one", { command: "printf 'compat bash'" }),
			tool.execute("bash-two", { command: "printf 'second call'" }),
		]);
		expect(results.map((result) => result.content)).toEqual([
			[{ type: "text", text: "compat bash" }],
			[{ type: "text", text: "second call" }],
		]);
		expect(tool.description).not.toContain("a shell command");
	},
);

async function hasLocalPowerShell(): Promise<boolean> {
	const executable = process.platform === "win32" ? "pwsh.exe" : "pwsh";
	const path = Object.entries(process.env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
	for (const directory of path
		.split(delimiter)
		.map((entry) => entry.replace(/^"(.*)"$/, "$1"))
		.filter(isAbsolute)) {
		try {
			await access(join(directory, executable));
			return true;
		} catch (error) {
			if (!(error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR"].includes(String(error.code))))
				throw error;
		}
	}
	return false;
}

it.skipIf(!(await hasLocalPowerShell()))("executes PowerShell using an explicit backend", async () => {
	const backend = await resolveShellBackend({ shell: "pwsh" });
	const tool = entry.createPowerShellToolDefinition(process.cwd(), { backend });
	const result = await tool.execute("pwsh", { command: "Write-Output 'compat PowerShell'" });
	expect(result.content).toEqual([{ type: "text", text: expect.stringMatching(/^compat PowerShell\r?\n$/) }]);
});

it("uses supplied shell operations without discovering a backend", async () => {
	const exec = vi.fn<entry.BashOperations["exec"]>(async (command, cwd, { onData }) => {
		onData(Buffer.from("custom operation"));
		return { exitCode: 0 };
	});
	const tool = entry.createBashToolDefinition(process.cwd(), { operations: { exec }, shellPath: "missing-shell" });
	const result = await tool.execute("custom", { command: "test" });
	expect(result.content).toEqual([{ type: "text", text: "custom operation" }]);
	expect(exec).toHaveBeenCalledOnce();
});

it("runs all file tools through the extension execute signature", async () => {
	const root = await mkdtemp(join(tmpdir(), "nal-entry-tools-"));
	try {
		const cwd = join(root, "workspace");
		await mkdir(cwd);
		const ctx = { cwd, model: undefined };
		const signal = new AbortController().signal;
		const update = vi.fn();
		await entry
			.createWriteTool(root)
			.execute("write", { path: "file.txt", content: "hello\nworld\n" }, signal, update, ctx);
		const read = await entry.createReadTool(root).execute("read", { path: "file.txt", offset: 2 }, signal, update, ctx);
		expect(read.content).toEqual([{ type: "text", text: expect.stringContaining("world") }]);
		await entry
			.createEditTool(root)
			.execute("edit", { path: "file.txt", edits: [{ oldText: "world", newText: "compat" }] }, signal, update, ctx);
		expect(await readFile(join(cwd, "file.txt"), "utf8")).toBe("hello\ncompat\n");
		const grep = entry.createGrepTool(root);
		expect(grep.description).not.toContain("regular expressions");
		expect((await grep.execute("grep", { path: "file.txt", pattern: "compat" }, signal, update, ctx)).content).toEqual([
			{ type: "text", text: expect.stringContaining("2: compat") },
		]);
		expect(grep.description).toContain("regular expressions");
		for (const result of [
			await entry.createFindTool(root).execute("find", { pattern: "*.txt" }, signal, update, ctx),
			await entry.createLsTool(root).execute("ls", {}, signal, update, ctx),
		]) {
			expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("file.txt") }]);
		}
		await writeFile(join(root, "other.txt"), "external");
		await expect(
			entry.createReadTool(root).execute("missing", { path: "other.txt" }, signal, update, ctx),
		).rejects.toThrow();
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

it("formats read line ranges including optional and numeric string arguments", () => {
	expect(entry.formatReadLineRange(null, null)).toBe("");
	expect(entry.formatReadLineRange(null, "5")).toBe(":1-5");
	expect(entry.formatReadLineRange("2", null)).toBe(":2");
	expect(entry.formatReadLineRange(2, 4)).toBe(":2-5");
	expect(entry.formatReadLineRange("bad", 4)).toBe("");
	expect(entry.formatReadLineRange(1, Infinity)).toBe("");
});

it("locates package paths relative to the entry and creates synthetic source metadata", () => {
	expect(entry.getPackageDir()).toBe(resolve(fileURLToPath(new URL("../..", import.meta.url))));
	expect(entry.getDocsPath()).toBe(join(entry.getPackageDir(), "docs"));
	expect(entry.createSyntheticSourceInfo("example.ts", { source: "fixture" })).toEqual({
		path: "example.ts",
		source: "fixture",
		scope: "temporary",
		origin: "top-level",
		baseDir: undefined,
	});
	expect(
		entry.createSyntheticSourceInfo("example.ts", {
			source: "fixture",
			scope: "project",
			origin: "package",
			changelogPath: "CHANGELOG.md",
		}),
	).toMatchObject({ scope: "project", origin: "package", changelogPath: "CHANGELOG.md" });
});

it("finds usage on the newest successful assistant entry with nonzero tokens", () => {
	const assistant = fauxAssistantMessage("response");
	const message = (
		id: string,
		stopReason: typeof assistant.stopReason,
		totalTokens: number,
	): entry.SessionMessageEntry => ({
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00Z",
		type: "message",
		message: { ...assistant, stopReason, usage: { ...assistant.usage, totalTokens } },
	});
	expect(
		entry.getLastAssistantUsage([message("one", "stop", 23), message("two", "error", 99), message("three", "stop", 0)]),
	).toMatchObject({ totalTokens: 23 });
	expect(entry.getLastAssistantUsage([message("one", "aborted", 23)])).toBeUndefined();
});

it("renders diff rows and limits text by the rendered rows", () => {
	expect(stripVTControlCharacters(entry.renderDiff("-1 before\n+1 after", { filePath: "example.ts" }))).toBe(
		"-1 before\n+1 after",
	);
	const text = "start\nmiddle\nend";
	expect(entry.truncateToVisualLines(text, 1, 10, 0, "start")).toMatchObject({ skippedCount: 2 });
	expect(
		entry.truncateToVisualLines(text, 1, 10).visualLines.map((line) => stripVTControlCharacters(line).trim()),
	).toEqual(["end"]);
	expect(entry.truncateToVisualLines(text, 0, 10)).toEqual({ visualLines: [], skippedCount: 3 });
});

it("documents the package-local docs, README helper status, and zero-cap truncation behavior", async () => {
	const text = await readFile(new URL("../../COMPATIBILITY.md", import.meta.url), "utf8");
	expect(text).toMatch(/getDocsPath.*repository and the installed package/);
	expect(text).toMatch(/getReadmePath.*package entry does not export a README path helper/);
	expect(text).toMatch(/truncateToVisualLines.*adapter.*zero line cap returns no lines/);
	expect(entry.truncateToVisualLines("one\ntwo", 0, 20)).toEqual({ visualLines: [], skippedCount: 2 });
});
