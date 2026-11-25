import { mkdir } from "node:fs/promises";
import { expect, test } from "vitest";
import { loadProjectContextFiles } from "../../src/resources/index.ts";
import { resourceFixtures } from "./fixtures.ts";

const { path, file } = resourceFixtures();

test("Global context comes first and the highest-precedence file from each ancestor follows in root-to-cwd order", async () => {
	const global = await file("agent/CLAUDE.md", "\uFEFFglobal\r\n");
	const ancestor = await file("AGENTS.md", "ancestor");
	await file("repo/CLAUDE.md", "lower priority");
	await file("repo/AGENTS.md", "lower priority");
	const override = await file("repo/AGENTS.override.md", "override");
	await mkdir(path("repo", "sub", "AGENTS.override.md"), { recursive: true });
	const leaf = await file("repo/sub/AGENTS.md", "leaf");
	const files = await loadProjectContextFiles({
		cwd: path("repo", "sub"),
		agentDir: path("agent"),
		projectTrusted: true,
	});
	expect(files.filter((entry) => [global, ancestor, override, leaf].includes(entry.path))).toEqual([
		{ path: global, content: "global\r\n" },
		{ path: ancestor, content: "ancestor" },
		{ path: override, content: "override" },
		{ path: leaf, content: "leaf" },
	]);
	expect(files.some(({ content }) => content === "lower priority")).toBe(false);
});

test("A global context file also in the ancestor chain appears only once", async () => {
	const global = await file("agent/AGENTS.md", "global");
	const leaf = await file("agent/sub/CLAUDE.md", "leaf");
	const files = await loadProjectContextFiles({
		cwd: path("agent", "sub"),
		agentDir: path("agent"),
		projectTrusted: true,
	});
	expect(files.filter(({ path }) => path === global || path === leaf).map(({ path }) => path)).toEqual([global, leaf]);
});

test("A nested linked worktree shadows the matching main worktree context file", async () => {
	const primary = await file("repo/AGENTS.md", "main");
	await file("repo/.git/HEAD", "ref: refs/heads/main");
	await file("repo/.git/worktrees/w/HEAD", "ref: refs/heads/worktree");
	await file("repo/.git/worktrees/w/commondir", "../..\n");
	await file("repo/worktrees/w/.git", "gitdir: ../../.git/worktrees/w\n");
	const worktree = await file("repo/worktrees/w/AGENTS.md", "worktree");
	const files = await loadProjectContextFiles({
		cwd: path("repo", "worktrees", "w"),
		agentDir: path("agent"),
		projectTrusted: true,
	});
	expect(files.map(({ path }) => path)).toContain(worktree);
	expect(files.map(({ path }) => path)).not.toContain(primary);
});

test.each([false, undefined])(
	"Untrusted context (%s) reports each skipped file and loads only user context",
	async (projectTrusted) => {
		const global = await file("agent/AGENTS.md", "User context");
		const ancestor = await file("agent/project/AGENTS.md", "Ancestor context");
		const override = await file("agent/project/leaf/AGENTS.override.md", "Override context");
		const fallback = await file("agent/project/leaf/CLAUDE.md", "Lower precedence context");
		const diagnostics: Parameters<typeof loadProjectContextFiles>[1] = [];
		const files = await loadProjectContextFiles(
			{ cwd: path("agent", "project", "leaf"), agentDir: path("agent"), projectTrusted },
			diagnostics,
		);
		expect(files).toEqual([{ path: global, content: "User context" }]);
		expect(diagnostics.filter(({ path: filePath }) => filePath?.startsWith(path("agent")))).toEqual(
			[override, fallback, ancestor].map((path) => ({
				path,
				type: "warning",
				message: "Skipped automatic context because the project is untrusted",
			})),
		);
	},
);
