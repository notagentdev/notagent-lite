import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { createExtensionDiscovery, loadExtensions } from "../../src/extensions/index.ts";

const entry = fileURLToPath(new URL("../../src/index.ts", import.meta.url));

it.each([
	["border-status-editor", "agent_start", "handlers"],
	["custom-compaction", "session_before_compact", "handlers"],
	["custom-header", "session_start", "handlers"],
	["handoff", "handoff", "commands"],
	["minimal-mode", "read", "tools"],
	["modal-editor", "session_start", "handlers"],
	["preset", "preset", "commands"],
	["qna", "qna", "commands"],
	["rainbow-editor", "session_start", "handlers"],
	["ssh", "read", "tools"],
	["subagent/index", "subagent", "tools"],
	["summarize", "summarize", "commands"],
	["tool-override", "read", "tools"],
] as const)("loads the upstream %s example through the package entry", async (name, registration, kind) => {
	const cwd = await mkdtemp(join(tmpdir(), "nal-entry-example-"));
	try {
		const copy = async (file: string) => {
			const source = new URL(`./fixtures/pi-examples/${file}.ts.fixture`, import.meta.url);
			const target = join(cwd, `${file}.ts`);
			await mkdir(dirname(target), { recursive: true });
			await writeFile(target, await readFile(source));
			return target;
		};
		const file = await copy(name);
		if (name === "subagent/index") await copy("subagent/agents");
		const discovery = createExtensionDiscovery({ cwd, agentDir: cwd, cliPaths: [file], noExtensions: true });
		const result = await discovery.discover(false);
		expect(result.errors).toEqual([]);
		const loaded = await loadExtensions(result.entries, { cwd, codingAgentEntry: entry });
		try {
			expect(loaded.errors).toEqual([]);
			expect(loaded.extensions).toHaveLength(1);
			expect(loaded.extensions[0]?.[kind].has(registration)).toBe(true);
		} finally {
			loaded.runtime.invalidate();
		}
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
