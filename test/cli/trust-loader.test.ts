import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { expect, it, vi } from "vitest";
import { loadMcpConfig } from "../../src/mcp/config.ts";
import * as modes from "../../src/modes/index.ts";
import { getProjectTrustPaths } from "../../src/resources/index.ts";
import { start } from "../modes/interactive/harness.ts";
import { capture, fixture, piped } from "./fixture.ts";

const projectReads = vi.hoisted(() => new Set<string>());
const contentReads = vi.hoisted(() => new Set<string>());

vi.mock("node:fs/promises", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs/promises")>();
	const tracked = <T extends typeof fs.stat | typeof fs.readdir | typeof fs.readFile | typeof fs.access>(
		method: T,
		reads = projectReads,
	) =>
		new Proxy(method, {
			apply(target, receiver, args) {
				if (typeof args[0] === "string") reads.add(args[0]);
				return Reflect.apply(target, receiver, args);
			},
		});
	return {
		...fs,
		stat: tracked(fs.stat),
		readdir: tracked(fs.readdir),
		readFile: tracked(tracked(fs.readFile, contentReads)),
		access: tracked(fs.access),
	};
});

function inside(root: string, path: string) {
	const tail = relative(root, path);
	return tail === "" || (!isAbsolute(tail) && tail !== ".." && !tail.startsWith(`..${sep}`));
}

it("keeps the trust probe in step with the filesystem paths the project loaders gate", async () => {
	const { baseArgs, cwd, agentDir, run } = await fixture();
	const ancestorContext = join(cwd, "AGENTS.md");
	const workDir = join(cwd, "child");
	const projectDir = join(workDir, ".notagent-lite");
	await mkdir(workDir);
	const leafContext = join(workDir, "CLAUDE.md");
	await mkdir(join(projectDir, "prompts"), { recursive: true });
	await writeFile(join(projectDir, "prompts", "fixture.md"), "A prompt");
	await writeFile(join(projectDir, "settings.json"), "{}");
	const nativeMcp = join(projectDir, "mcp.json");
	const piMcp = join(workDir, ".pi", "mcp.json");
	await mkdir(dirname(piMcp), { recursive: true });
	await writeFile(nativeMcp, '{"mcpServers":{"native":{"command":"fixture"}}}');
	await writeFile(piMcp, '{"mcpServers":{"legacy":{"command":"fixture"}}}');
	await writeFile(ancestorContext, "Ancestor context");
	await writeFile(leafContext, "Leaf context");
	const reads = async (trusted: boolean) => {
		const host = vi.spyOn(modes, "runInteractiveMode").mockImplementationOnce(async (runtime, options) => {
			const app = await start(runtime, options);
			try {
				const mcp = await loadMcpConfig({
					cwd: workDir,
					agentDir,
					homedir: cwd,
					projectTrusted: runtime.projectTrusted,
				});
				expect(mcp.servers.map(({ name }) => name)).toEqual(trusted ? ["legacy", "native"] : []);
				const paths = runtime.resourceLoader.getContextFiles().map(({ path }) => path);
				for (const path of [ancestorContext, leafContext]) expect(paths.includes(path)).toBe(trusted);
				expect(runtime.resourceLoader.getPrompts().prompts.map(({ name }) => name)).toEqual(trusted ? ["fixture"] : []);
			} finally {
				await app.quit();
			}
			return 0;
		});
		const stdin = Object.assign(piped(), { isTTY: true });
		projectReads.clear();
		contentReads.clear();
		try {
			const result = run([...baseArgs, "--offline", "--no-session", trusted ? "--trust" : "--no-trust"], {
				stdin,
				cwd: workDir,
				stdout: Object.assign(capture().stream, { isTTY: true }),
			});
			expect(await result.done, result.stderr.text()).toBe(0);
			for (const path of [ancestorContext, leafContext, nativeMcp, piMcp]) expect(contentReads.has(path)).toBe(trusted);
			return new Set([...projectReads].filter((path) => inside(cwd, path) && !inside(agentDir, path)));
		} finally {
			stdin.destroy();
			host.mockRestore();
		}
	};
	const untrusted = await reads(false);
	const trusted = await reads(true);
	// Git metadata and Windows PATHEXT probes for the fixture MCP command are runtime lookups.
	const gated = [...trusted].filter(
		(path) =>
			!untrusted.has(path) &&
			basename(path) !== ".git" &&
			!(process.platform === "win32" && /^fixture\.[^.]+$/i.test(basename(path)) && dirname(path) === workDir),
	);
	const catalog = await getProjectTrustPaths(workDir, agentDir);
	expect(catalog).toEqual(expect.arrayContaining([ancestorContext, leafContext, nativeMcp, piMcp]));
	expect(gated).toContain(join(projectDir, "prompts", "fixture.md"));
	expect(gated.filter((path) => !catalog.some((entry) => inside(entry, path)))).toEqual([]);
});
