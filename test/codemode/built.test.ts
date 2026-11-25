import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { stageRelease } from "../cli/release-fixture.ts";

const exec = promisify(execFile);
const tsc = fileURLToPath(new URL("../../node_modules/typescript/bin/tsc", import.meta.url));

it("runs read and the native shell from code mode through the compiled CLI", { timeout: 45_000 }, async (test) => {
	const { cwd, temporary, tui } = await stageRelease(test);
	await exec(process.execPath, [tsc, "-p", "tsconfig.build.json", "--noCheck"], { cwd: tui });
	await exec(process.execPath, [tsc, "-p", "tsconfig.build.json", "--noCheck"], { cwd });

	const extension = join(cwd, "code-extension.mjs");
	const shell = process.platform === "win32" ? "powershell" : "bash";
	await writeFile(join(cwd, "probe.txt"), "private-file");
	await writeFile(
		extension,
		`
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import codemode from "./dist/codemode/index.js";
export default async function (pi) {
	await codemode(pi);
	const faux = fauxProvider({ provider: "built-code", models: [{ id: "demo" }] });
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("codemode", { code: ${JSON.stringify(`
			const file = await tools.read({path: "probe.txt"});
			const shell = await tools.${shell}({command: "echo private-shell"});
			return file.includes("private-file") && shell.output.includes("private-shell") ? "verified" : "failed";
		`)} })),
		(context) => {
			const results = context.messages.filter(({ role }) => role === "toolResult");
			const output = results.flatMap(({ content }) => content).filter(({ type }) => type === "text").map(({ text }) => text).join("\\n");
			const clean = results.length === 1 && results[0].toolName === "codemode" &&
				output.endsWith("verified") && !/private-file|private-shell/.test(output);
			return fauxAssistantMessage(clean ? "clean output" : JSON.stringify(results));
		},
	]);
	pi.registerProvider(faux.provider);
}
`,
	);
	const command = exec(
		process.execPath,
		[
			join(cwd, "dist", "cli.js"),
			"--offline",
			"--no-session",
			"--no-extensions",
			"-e",
			extension,
			"--tools",
			`read,${shell},codemode`,
			"--provider",
			"built-code",
			"--model",
			"demo",
			"go",
		],
		{ cwd, env: { ...process.env, NOTAGENT_LITE_AGENT_DIR: join(temporary, "agent") }, timeout: 10_000 },
	);
	command.child.stdin?.end();
	expect(await command).toEqual({ stdout: "clean output\n", stderr: "" });
});
