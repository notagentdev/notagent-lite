import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { stageRelease } from "./release-fixture.ts";

const exec = promisify(execFile);

it("builds executable CLI and declarations from clean trees and loads extensions from dist", {
	timeout: 45_000,
}, async (test) => {
	const { cwd, temporary, tui } = await stageRelease(test);
	const agentDir = join(temporary, "agent");
	await (process.platform === "win32"
		? exec("cmd.exe", ["/d", "/s", "/c", "npm run build"], { cwd })
		: exec("npm", ["run", "build"], { cwd }));

	const cli = join(cwd, "dist", "cli.js");
	expect((await readFile(cli, "utf8")).split("\n")[0]).toBe("#!/usr/bin/env node");
	if (process.platform !== "win32") await access(cli, constants.X_OK);
	await Promise.all([access(join(cwd, "dist", "index.d.ts")), access(join(tui, "dist", "index.d.ts"))]);

	const ext = join(cwd, "built-extension.ts");
	await writeFile(
		ext,
		`
		import { VERSION } from "notagent-lite";
		import { Text } from "@mariozechner/pi-tui";
		import { Text as ForkText } from "@notagent-lite/tui";
		import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
		export default function (pi) {
			if (Text !== ForkText || !VERSION) throw new Error("Unexpected compatibility modules");
			const faux = fauxProvider({ provider: "built-smoke", models: [{ id: "demo" }] });
			faux.setResponses([fauxAssistantMessage("built extension response")]);
			pi.registerProvider(faux.provider);
		}
	`,
	);
	const options = { cwd, env: { ...process.env, NOTAGENT_LITE_AGENT_DIR: agentDir }, timeout: 10_000 };
	const run = (args: string[]) => {
		const command = exec(process.execPath, [cli, ...args], options);
		command.child.stdin?.end();
		return command;
	};
	const version = await run(["--version"]);
	expect(version.stdout).toMatch(/^\d+\.\d+\.\d+\n$/);
	const help = await run(["--help", "--offline", "--no-extensions"]);
	expect(help.stdout).toContain("Usage: notagent-lite");
	const result = await run([
		"--offline",
		"--no-session",
		"--no-extensions",
		"-e",
		ext,
		"--provider",
		"built-smoke",
		"--model",
		"demo",
		"go",
	]);
	expect(result).toEqual({ stdout: "built extension response\n", stderr: "" });
});
