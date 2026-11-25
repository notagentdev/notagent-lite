import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { createExtensionDiscovery, loadExtensions } from "../../src/extensions/index.ts";
import { execFileCaptured } from "../../src/process/index.ts";
import { windowsOnly } from "../platform.ts";
import { platformWorkspace } from "./workspace.ts";

const bin = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const fauxExtension = fileURLToPath(new URL("../modes/rpc/faux-extension.ts", import.meta.url));
const codingAgentEntry = fileURLToPath(new URL("../../src/index.ts", import.meta.url));

windowsOnly("requires Windows").suite("Windows built CLI and extension loading", () => {
	const workspace = platformWorkspace();

	async function runCli(...args: string[]) {
		const cwd = workspace();
		const result = await execFileCaptured(process.execPath, [bin, ...args], {
			cwd,
			env: { ...process.env, NOTAGENT_LITE_AGENT_DIR: join(cwd, "agent") },
			stdin: "",
			timeoutMs: 10_000,
			maxBytes: 16_384,
		});
		expect(result.outcome, `Built notagent-lite ${args.join(" ")}: ${JSON.stringify(result)}`).toEqual({
			kind: "exited",
			code: 0,
			drained: true,
		});
		return result;
	}

	test("prints notagent-lite --version from the built binary", async () => {
		const result = await runCli("--version");
		const { default: manifest } = await import("../../package.json", { with: { type: "json" } });
		expect(result.stdout.trim()).toBe(manifest.version);
		expect(result.stderr).toBe("");
	});

	test("prints the faux provider's response through the built notagent-lite -p entry point", async () => {
		const result = await runCli(
			"-p",
			"--offline",
			"--no-session",
			"--no-tools",
			"--extension",
			fauxExtension,
			"--provider",
			"rpc-e2e",
			"--model",
			"test-model",
			"--api-key",
			"faux",
			"Say hello",
		);
		expect(result.stdout.trim()).toBe("answer from the faux provider");
		expect(result.stderr).toContain("extension startup: startup");
	});

	test("imports an extension and its relative dependency from a drive-letter path", async () => {
		const cwd = workspace();
		const path = join(cwd, "drive extension.ts");
		expect(path).toMatch(/^[A-Z]:\\/i);
		await writeFile(join(cwd, "helper.ts"), 'export const value = "drive import succeeded";');
		await writeFile(
			path,
			'import { value } from "./helper.ts"; export default (pi) => pi.registerFlag("drive", { type: "string", default: value });',
		);
		const discovery = createExtensionDiscovery({ cwd, agentDir: cwd, cliPaths: [path], noExtensions: true });
		const { entries, errors } = await discovery.discover(false);
		expect(errors).toEqual([]);
		expect(entries).toMatchObject([{ path }]);
		const loaded = await loadExtensions(entries, { cwd, codingAgentEntry });
		expect(loaded.errors).toEqual([]);
		expect(loaded.runtime.flagValues.get("drive")).toBe("drive import succeeded");
	});
});
