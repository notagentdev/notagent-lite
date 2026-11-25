import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));
const runNpm = (args: string[], cwd: string) =>
	process.platform === "win32"
		? exec("cmd.exe", ["/d", "/s", "/c", "npm", ...args], { cwd, timeout: 55_000 })
		: exec("npm", args, { cwd, timeout: 55_000 });

it("packs documentation and the renderer and runs an isolated npm consumer under both pi scopes", {
	timeout: 65_000,
}, async (test) => {
	const cwd = await mkdtemp(join(tmpdir(), "bpi-consumer-"));
	test.onTestFinished(() => rm(cwd, { recursive: true, force: true }));
	const agentDir = join(cwd, "agent");
	const consumer = join(cwd, "consumer");
	await mkdir(consumer);
	const { stdout } = await runNpm(
		["pack", "--json", "--pack-destination", process.platform === "win32" ? `"${cwd}"` : cwd],
		root,
	);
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
			"node_modules/@better-pi/tui/PATCHES.md",
			"node_modules/@better-pi/tui/dist/index.js",
			"node_modules/@better-pi/tui/dist/index.d.ts",
		]),
	);
	expect(paths.some((path) => path.startsWith("docs/audit/"))).toBe(true);
	for (const platform of ["darwin", "linux", "win32"]) {
		expect(
			paths.filter(
				(path) =>
					path.startsWith(`node_modules/@better-pi/tui/native/${platform}/prebuilds/`) && path.endsWith(".node"),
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
			'import { VERSION, getDocsPath } from "better-pi"; import { access } from "node:fs/promises"; await access(getDocsPath()); console.log(VERSION);',
		],
		{ cwd: consumer },
	);
	const packageDir = join(consumer, "node_modules", "better-pi");
	await access(join(packageDir, "dist", "index.d.ts"));
	const types = join(consumer, "entry.mts");
	await writeFile(
		types,
		'import { VERSION, type ExtensionAPI } from "better-pi"; export function extension(pi: ExtensionAPI) { pi.on("session_start", () => console.log(VERSION)); }',
	);
	await exec(
		process.execPath,
		[
			join(root, "node_modules", "typescript", "bin", "tsc"),
			"--ignoreConfig",
			"--noEmit",
			"--skipLibCheck",
			"--module",
			"nodenext",
			types,
		],
		{ cwd: consumer },
	);

	const cli = join(consumer, "node_modules", ".bin", process.platform === "win32" ? "bpi.cmd" : "bpi");
	const run = (args: string[]) => {
		const options = { cwd: consumer, env: { ...process.env, BPI_AGENT_DIR: agentDir }, timeout: 10_000 };
		const child =
			process.platform === "win32"
				? exec("cmd.exe", ["/d", "/s", "/c", "node_modules\\.bin\\bpi.cmd", ...args], options)
				: exec(cli, args, options);
		child.child.stdin?.end();
		return child;
	};
	expect(await run(["--version"])).toEqual({ stdout: entry, stderr: "" });
	await writeFile(
		join(consumer, "consumer-extension.ts"),
		`
		import { VERSION } from "better-pi";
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
