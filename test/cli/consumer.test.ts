import { execFile } from "node:child_process";
import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { stageRelease } from "./release-fixture.ts";

const exec = promisify(execFile);
// A real pack plus an offline install of every dependency takes about a minute on a developer machine.
const NPM_TIMEOUT = 150_000;
const runNpm = (args: string[], cwd: string) =>
	process.platform === "win32"
		? exec("cmd.exe", ["/d", "/s", "/c", "npm", ...args], { cwd, timeout: NPM_TIMEOUT })
		: exec("npm", args, { cwd, timeout: NPM_TIMEOUT });

it("packs documentation and the renderer and runs an isolated npm consumer under both pi scopes", {
	timeout: 2 * NPM_TIMEOUT + 60_000,
}, async (test) => {
	const { cwd, temporary } = await stageRelease(test);
	const agentDir = join(temporary, "agent");
	const consumer = join(temporary, "consumer");
	await mkdir(consumer);
	// npm otherwise walks up to an ancestor package when the temp root is inside a checkout.
	await writeFile(join(consumer, "package.json"), '{"private":true}\n');
	// Pass a relative destination so cmd.exe does not have to reparse a quoted path.
	const { stdout } = await runNpm(["pack", "--json", "--pack-destination", ".."], cwd);
	const [pack]: { filename: string; files: { path: string }[] }[] = JSON.parse(stdout);
	if (!pack) throw new Error("npm pack did not report an artifact");
	const paths = pack.files.map(({ path }) => path);
	expect(paths).toEqual(
		expect.arrayContaining([
			"dist/cli.js",
			"dist/index.js",
			"dist/index.d.ts",
			"README.md",
			"COMPATIBILITY.md",
			"LICENSE",
			"NOTICE",
			"docs/ARCHITECTURE.md",
			"docs/spec/context-folding.md",
			"docs/spec/hooks.md",
			"packages/tui/PATCHES.md",
			"packages/tui/LICENSE",
			"node_modules/@notagent-lite/tui/PATCHES.md",
			"node_modules/@notagent-lite/tui/dist/index.js",
			"node_modules/@notagent-lite/tui/dist/index.d.ts",
		]),
	);
	expect(paths.some((path) => path.startsWith("docs/audit/"))).toBe(true);
	for (const platform of ["darwin", "linux", "win32"]) {
		expect(
			paths.filter(
				(path) =>
					path.startsWith(`node_modules/@notagent-lite/tui/native/${platform}/prebuilds/`) && path.endsWith(".node"),
			),
		).toHaveLength(2);
	}
	try {
		await runNpm(
			["install", "--prefer-offline", "--offline", "--no-audit", "--no-fund", `../${pack.filename}`],
			consumer,
		);
	} catch (error) {
		if (!(error instanceof Error) || !error.message.includes("ENOTCACHED")) throw error;
		const reason = error.message
			.split("\n")
			.filter((line) => /ENOTCACHED|no cached response/i.test(line))
			.join(" ");
		const notice = `Skipping isolated npm install because the local npm cache cannot satisfy it. ${reason}`;
		process.stderr.write(`${notice}\n`);
		test.skip(true, notice);
	}
	const { stdout: entry } = await exec(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			'import { VERSION, getDocsPath } from "notagent-lite"; import { access } from "node:fs/promises"; await access(getDocsPath()); console.log(VERSION);',
		],
		{ cwd: consumer },
	);
	const packageDir = join(consumer, "node_modules", "notagent-lite");
	await access(join(packageDir, "dist", "index.d.ts"));
	const types = join(consumer, "entry.mts");
	await writeFile(
		types,
		'import { VERSION, type ExtensionAPI } from "notagent-lite"; export function extension(pi: ExtensionAPI) { pi.on("session_start", () => console.log(VERSION)); }',
	);
	await exec(
		process.execPath,
		[
			join(cwd, "node_modules", "typescript", "bin", "tsc"),
			"--ignoreConfig",
			"--noEmit",
			"--skipLibCheck",
			"--module",
			"nodenext",
			types,
		],
		{ cwd: consumer },
	);

	const cli = join(
		consumer,
		"node_modules",
		".bin",
		process.platform === "win32" ? "notagent-lite.cmd" : "notagent-lite",
	);
	const run = (args: string[]) => {
		const options = { cwd: consumer, env: { ...process.env, NOTAGENT_LITE_AGENT_DIR: agentDir }, timeout: 10_000 };
		const child =
			process.platform === "win32"
				? exec("cmd.exe", ["/d", "/s", "/c", "node_modules\\.bin\\notagent-lite.cmd", ...args], options)
				: exec(cli, args, options);
		child.child.stdin?.end();
		return child;
	};
	expect(await run(["--version"])).toEqual({ stdout: entry, stderr: "" });
	await writeFile(
		join(consumer, "consumer-extension.ts"),
		`
		import { VERSION } from "notagent-lite";
		import { VERSION as earendil } from "@earendil-works/pi-coding-agent";
		import { VERSION as mario } from "@mariozechner/pi-coding-agent";
		import { Text as EarendilText } from "@earendil-works/pi-tui";
		import { Text as MarioText } from "@mariozechner/pi-tui";
		import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";

		export default (pi) => {
			if (VERSION !== earendil || VERSION !== mario || EarendilText !== MarioText) throw new Error("Pi aliases differ");
			const faux = fauxProvider({ provider: "packed-consumer", models: [{ id: "demo" }] });
			faux.setResponses([fauxAssistantMessage("packed response")]);
			pi.registerProvider(faux.provider);
		};
	`,
	);
	expect(
		await run([
			"--offline",
			"--no-session",
			"--no-extensions",
			"-e",
			"consumer-extension.ts",
			"--provider",
			"packed-consumer",
			"--model",
			"demo",
			"go",
		]),
	).toEqual({ stdout: "packed response\n", stderr: "" });
});
