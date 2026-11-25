import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { parseArgs } from "../../src/cli/args.ts";
import { selectModel } from "../../src/cli/model.ts";
import { SettingsManager } from "../../src/config/index.ts";
import { ModelRuntime } from "../../src/models/index.ts";
import { SessionManager } from "../../src/session/index.ts";
import { posixOnly } from "../platform.ts";
import { fixture } from "./fixture.ts";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const start = fileURLToPath(new URL("../../start.sh", import.meta.url));
const listArgs = ["--offline", "--no-extensions", "--list-models", "cline-pass"];

it("lists all eight ClinePass models through the binary with a fixture key", async () => {
	const { cwd, agentDir } = await fixture();
	const { stdout, stderr } = await exec(process.execPath, [cli, ...listArgs], {
		cwd,
		env: { ...process.env, NOTAGENT_LITE_AGENT_DIR: agentDir, CLINE_API_KEY: "fixture-cline-key" },
	});
	expect(stderr).toBe("");
	expect(stdout.trimEnd().split("\n")).toHaveLength(9);
	expect(stdout).toMatch(/^cline-pass +cline-pass\/kimi-k3 +1M +943\.7K +yes +yes$/m);
	expect(stdout).toMatch(/^cline-pass +cline-pass\/deepseek-v4-pro +1M +384K +yes +no$/m);
});

it("selects the prefixed model id with an explicit ClinePass provider", async () => {
	const models = await ModelRuntime.create({
		selectedProvider: "cline-pass",
		authContext: { env: async () => undefined, fileExists: async () => false },
	});
	const session = SessionManager.inMemory(process.cwd());
	try {
		const selection = await selectModel(
			parseArgs(["--provider", "cline-pass", "--model", "cline-pass/kimi-k3", "--api-key", "fixture-cline-key"]),
			models,
			SettingsManager.inMemory(),
			session,
			"print",
			new AbortController().signal,
			(message) => {
				throw new Error(message);
			},
		);
		expect(selection.model).toMatchObject({ provider: "cline-pass", id: "cline-pass/kimi-k3" });
		expect(models.getProviderAuthStatus("cline-pass")).toMatchObject({ source: "runtime" });
	} finally {
		await session.close();
		await models.close();
	}
});

posixOnly("start.sh is a bash script").test("strips CLINE_API_KEY before listing models with --no-env", async () => {
	const { cwd, agentDir } = await fixture();
	const { stdout, stderr } = await exec(start, ["--no-env", ...listArgs], {
		cwd,
		env: { ...process.env, NOTAGENT_LITE_AGENT_DIR: agentDir, CLINE_API_KEY: "fixture-cline-key" },
	});
	expect(stdout.trim().split("\n")).toHaveLength(1);
	expect(stderr).toContain("Running without provider credentials from the environment.");
});
