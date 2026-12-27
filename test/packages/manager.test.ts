import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getProjectPaths, SettingsManager } from "../../src/config/index.ts";
import * as filesystem from "../../src/fs/index.ts";
import {
	PACKAGE_HELP,
	PackageManager,
	type PackageProgressEvent,
	parsePackageSource,
} from "../../src/packages/index.ts";
import * as processes from "../../src/process/index.ts";

let dir: string;
let cwd: string;
let agentDir: string;
let store: string;
let events: PackageProgressEvent[];

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "notagent-lite package test "));
	cwd = join(dir, "project");
	agentDir = join(dir, "agent");
	store = join(agentDir, "packages");
	events = [];
	await mkdir(cwd);
	vi.stubEnv("npm_config_offline", "true");
	vi.stubEnv("npm_config_cache", join(dir, "npm-cache"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await rm(dir, { recursive: true, force: true });
});

async function manager({ offline = false, projectTrusted = true } = {}) {
	const settingsManager = await SettingsManager.create(cwd, agentDir, { projectTrusted });
	const packages = new PackageManager({
		cwd,
		agentDir,
		settingsManager,
		offline,
		onProgress: (event) => events.push(event),
	});
	return { packages, settingsManager };
}

async function write(path: string, text: string) {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, text);
}

async function command(file: string, args: string[], workingDir: string) {
	const result = await processes.execFileCaptured(file, args, { cwd: workingDir, timeoutMs: 15_000, maxBytes: 65_536 });
	if (result.outcome.kind !== "exited" || result.outcome.code !== 0) {
		throw new Error(`${file} ${args.join(" ")}: ${result.stderr} ${result.stdout}`);
	}
	return result.stdout.trim();
}

async function pack(version: string, tarballName = "fixture.tgz") {
	const fixture = join(dir, "npm-fixture");
	await write(
		join(fixture, "package.json"),
		JSON.stringify({
			name: "@fixture/pi-tools",
			version,
			pi: { extensions: ["index.js"] },
			peerDependencies: { "@fixture/host-provided": "*" },
			scripts: { postinstall: "node setup.cjs" },
		}),
	);
	await write(join(fixture, "index.js"), `export default () => "${version}";\n`);
	await write(join(fixture, "setup.cjs"), 'require("node:fs").writeFileSync("script-ran", "yes");\n');
	const npm = process.env.npm_execpath;
	if (!npm) throw new Error("npm_execpath is required when running the tests via npx");
	// npm pack creates the package once. npm:file: exercises the real install path with npm offline.
	const output = await command(
		process.execPath,
		[npm, "pack", "--ignore-scripts", "--offline", "--pack-destination", dir],
		fixture,
	);
	const path = join(dir, tarballName);
	await rm(path, { force: true });
	await rename(join(dir, output), path);
	return `npm:file:${path}`;
}

async function gitFixture(dependencyPath?: string) {
	const bare = join(dir, "bare repo.git");
	const work = join(dir, "git-fixture");
	await mkdir(work);
	const git = (...args: string[]) => command("git", args, work);
	await git("init", "--bare", "--initial-branch=main", bare);
	await git("init", "--initial-branch=main");
	await git("config", "user.name", "Package Test");
	await git("config", "user.email", "test@example.invalid");
	await git("config", "commit.gpgsign", "false");
	await git("remote", "add", "origin", pathToFileURL(bare).href);
	if (dependencyPath) {
		await copyFile(dependencyPath, join(work, "dependency.tgz"));
		await write(
			join(work, "package.json"),
			JSON.stringify({
				name: "git-fixture",
				dependencies: { "@fixture/pi-tools": "file:dependency.tgz" },
			}),
		);
	}
	const publish = async (content: string) => {
		await write(join(work, "extensions", "main.ts"), content);
		await git("add", ".");
		await git("commit", "-m", content);
		await git("push", "origin", "main");
		return git("rev-parse", "HEAD");
	};
	const first = await publish("first");
	await git("tag", "v1");
	await git("push", "origin", "v1");
	return { source: `git:${pathToFileURL(bare).href}`, publish, first };
}

it("installs, lists, updates and removes an npm tarball with lifecycle scripts disabled by default", async () => {
	const source = await pack("1.0.0");
	const { packages } = await manager();
	const install = await packages.install(source);
	expect(install).toMatchObject({ source, scope: "user", status: "installed", revision: "1.0.0" });
	const path = install.installedPath;
	if (!path) throw new Error(install.message ?? "Installation failed");
	expect(path.startsWith(store)).toBe(true);
	await expect(readFile(join(path, "script-ran"))).rejects.toMatchObject({ code: "ENOENT" });
	expect(PACKAGE_HELP).toMatch(/disabled by default.*allowPackageScripts/);
	expect((await packages.list()).packages).toMatchObject([
		{ source, scope: "user", installedPath: path, revision: "1.0.0" },
	]);
	expect(await packages.resolveAll()).toMatchObject({
		resources: [{ kind: "extensions", path: join(path, "index.js") }],
		diagnostics: [],
	});

	await pack("1.1.0");
	const [update] = (await packages.update(source)).results;
	expect(update).toMatchObject({ status: "updated", revision: "1.1.0" });
	if (!update?.installedPath) throw new Error("Missing updated path");
	expect(await readFile(join(update.installedPath, "index.js"), "utf8")).toContain("1.1.0");
	expect(await readFile(join(path, "index.js"), "utf8")).toContain("1.0.0");

	expect(await packages.remove(source)).toMatchObject({ status: "removed" });
	expect((await packages.list()).packages).toEqual([]);
	expect(await readdir(store)).toEqual([]);
	expect(events.map((event) => [event.action, event.type])).toEqual([
		["install", "start"],
		["install", "complete"],
		["list", "start"],
		["list", "complete"],
		["update", "start"],
		["update", "complete"],
		["remove", "start"],
		["remove", "complete"],
		["list", "start"],
		["list", "complete"],
	]);
}, 30_000);

it("runs lifecycle scripts only with an explicit global setting", async () => {
	const source = await pack("1.0.0");
	await write(join(agentDir, "settings.json"), '{"allowPackageScripts":true}');
	const { packages } = await manager();
	const install = await packages.install(source);
	const path = install.installedPath;
	if (!path) throw new Error(install.message ?? "Installation failed");
	expect(await readFile(join(path, "script-ran"), "utf8")).toBe("yes");
}, 30_000);

it("uses the highest matching registry version on install and update", async () => {
	await pack("1.9.0", "first.tgz");
	await pack("1.10.0", "second.tgz");
	const byVersion = new Map([
		["1.9.0", `file:${join(dir, "first.tgz")}`],
		["1.10.0", `file:${join(dir, "second.tgz")}`],
	]);
	const run = processes.execFileCaptured;
	const lookups: string[] = [];
	const selected: string[] = [];
	let matches = ["1.9.0", "1.4.2"];
	// Replace the registry lookup and serve the selected version through real offline npm install.
	vi.spyOn(processes, "execFileCaptured").mockImplementation((file, args, options, host) => {
		const separator = args.indexOf("--");
		if (args.includes("view")) {
			lookups.push(args[separator + 1] ?? "");
			return Promise.resolve({
				stdout: JSON.stringify(matches),
				stderr: "",
				truncated: false,
				outcome: { kind: "exited", code: 0, drained: true },
			});
		}
		const spec = args.at(-1) ?? "";
		selected.push(spec);
		const fixture = byVersion.get(spec.split("@").at(-1) ?? "");
		if (!fixture) throw new Error(`Unexpected npm argument: ${spec}`);
		return run(file, [...args.slice(0, -1), fixture], options, host);
	});
	const { packages } = await manager();
	const source = "npm:@fixture/pi-tools@^1.0.0";
	expect(await packages.install(source)).toMatchObject({ status: "installed", revision: "1.9.0" });
	matches = ["1.9.0", "1.10.0", "1.10.0-rc.12", "1.4.2"];
	expect((await packages.update(source)).results).toMatchObject([{ status: "updated", revision: "1.10.0" }]);
	expect(lookups).toEqual(["@fixture/pi-tools@^1.0.0", "@fixture/pi-tools@^1.0.0"]);
	expect(selected).toEqual(["@fixture/pi-tools@1.9.0", "@fixture/pi-tools@1.10.0"]);
	expect((await packages.list()).packages).toMatchObject([{ source }]);
}, 30_000);

it("installs separate git refs, updates the remote default branch, and removes the scoped versions by repository identity", async () => {
	const { source, publish, first } = await gitFixture();
	const { packages } = await manager();
	const main = await packages.install(source);
	expect(main).toMatchObject({ status: "installed", revision: first });
	const tagged = await packages.install(`${source}@v1`, { local: true });
	expect(tagged).toMatchObject({ scope: "project", status: "installed", revision: first });
	if (!main.installedPath || !tagged.installedPath)
		throw new Error(main.message ?? tagged.message ?? "Git install failed");
	expect(tagged.installedPath.startsWith(join(getProjectPaths(cwd).dir, "packages"))).toBe(true);
	expect((await packages.list()).packages).toHaveLength(2);
	expect((await packages.resolveAll({ projectTrusted: true })).resources).toMatchObject([
		{ sourceInfo: { scope: "project", source: `${source}@v1` } },
	]);
	const second = await publish("second");
	const update = await packages.update(source);
	expect(update).toMatchObject({
		results: [
			{ status: "updated", revision: second },
			{ status: "unchanged", revision: first },
		],
		diagnostics: [],
	});
	const updated = update.results[0]?.installedPath;
	if (!updated) throw new Error("Missing updated path");
	expect(await readFile(join(updated, "extensions", "main.ts"), "utf8")).toBe("second");
	expect(await readFile(join(main.installedPath, "extensions", "main.ts"), "utf8")).toBe("first");
	expect(await readFile(join(tagged.installedPath, "extensions", "main.ts"), "utf8")).toBe("first");
	const pinned = await packages.install(`${source}@${first}`);
	expect(pinned).toMatchObject({ status: "installed", revision: first });
	expect(pinned.installedPath).not.toBe(main.installedPath);
	expect(await readFile(join(updated, "extensions", "main.ts"), "utf8")).toBe("second");
	expect(await packages.remove(source)).toMatchObject({ status: "removed" });
	expect(await readdir(store)).toEqual([]);
	expect(await packages.remove(source, { local: true })).toMatchObject({ status: "removed" });
	expect(await readdir(join(getProjectPaths(cwd).dir, "packages"))).toEqual([]);
}, 30_000);

it("installs and updates a package at an abbreviated commit", async () => {
	const { source, publish, first } = await gitFixture();
	const { packages } = await manager();
	await publish("second");
	const pinned = await packages.install(`${source}@${first.slice(0, 8)}`);
	expect(pinned).toMatchObject({ status: "installed", revision: first });
	expect(await readFile(join(pinned.installedPath ?? "", "extensions", "main.ts"), "utf8")).toBe("first");
	expect(await packages.update(`${source}@${first.slice(0, 8)}`)).toMatchObject({
		results: [{ status: "unchanged", revision: first }],
	});
	expect(await packages.install(`${source}@0123abc`)).toMatchObject({
		status: "error",
		message: expect.stringContaining("git failed"),
	});
}, 30_000);

it("installs a git package's runtime dependencies while keeping their lifecycle scripts disabled", async () => {
	await pack("1.0.0");
	const { source } = await gitFixture(join(dir, "fixture.tgz"));
	const { packages } = await manager();
	const installed = await packages.install(source);
	if (!installed.installedPath) throw new Error(installed.message ?? "Git install failed");
	const dependency = join(installed.installedPath, "node_modules", "@fixture", "pi-tools");
	expect(await readFile(join(dependency, "index.js"), "utf8")).toContain("1.0.0");
	await expect(readFile(join(dependency, "script-ran"))).rejects.toMatchObject({ code: "ENOENT" });
}, 30_000);

it("keeps local projects in place, resolves settings-relative paths, and applies project deltas only with trust", async () => {
	const local = join(cwd, "local");
	await write(join(local, "extensions", "one.ts"), "");
	await write(join(local, "extensions", "two.ts"), "");
	const { packages, settingsManager } = await manager();
	expect(await packages.install("./local")).toMatchObject({ status: "installed", installedPath: local });
	settingsManager.setPackages([{ source: "../project/local", extensions: ["one.ts"] }]);
	settingsManager.setProjectPackages([
		{ source: "../local", autoload: false, extensions: ["-extensions/one.ts", "+extensions/two.ts"] },
	]);
	await settingsManager.flush();
	expect((await packages.list()).packages).toMatchObject([
		{ filtered: true, scope: "user", installedPath: local },
		{ filtered: true, scope: "project", installedPath: local },
	]);
	expect(await packages.resolveAll({ projectTrusted: false })).toMatchObject({
		resources: [{ path: join(local, "extensions", "one.ts"), sourceInfo: { scope: "user" } }],
		diagnostics: [],
	});
	expect(await packages.resolveAll({ projectTrusted: true })).toMatchObject({
		resources: [{ path: join(local, "extensions", "two.ts"), sourceInfo: { scope: "project" } }],
		diagnostics: [],
	});
	settingsManager.setProjectPackages([{ source: "../local", autoload: false, extensions: [] }]);
	await settingsManager.flush();
	expect(await packages.resolveAll({ projectTrusted: true })).toEqual({ resources: [], diagnostics: [] });
	expect((await packages.update("./local")).results).toMatchObject([{ status: "unchanged" }, { status: "unchanged" }]);
	expect(await packages.remove("./local", { local: true })).toMatchObject({ status: "removed" });
	expect(await packages.remove("./local")).toMatchObject({ status: "removed" });
	expect(await packages.remove("./local")).toMatchObject({ status: "not-configured" });
	expect(await readdir(join(local, "extensions"))).toEqual(["one.ts", "two.ts"]);
	const untrusted = await manager({ projectTrusted: false });
	expect(await untrusted.packages.install("./local", { local: true })).toMatchObject({
		status: "error",
		message: expect.stringContaining("trusted"),
	});
	expect(await untrusted.packages.remove("./local", { local: true })).toMatchObject({
		status: "error",
		message: expect.stringContaining("trusted"),
	});
});

it("loads the entry point of a local extension directory without copying its files", async () => {
	const extension = join(cwd, "extension", "index.ts");
	await write(extension, "export default () => {};\n");
	const { packages } = await manager({ offline: true });
	expect(await packages.install("./extension")).toMatchObject({ status: "installed" });
	expect(await packages.resolveAll()).toMatchObject({
		resources: [{ kind: "extensions", path: extension }],
		diagnostics: [],
	});
});

it("skips managed commands offline and still resolves installed packages and reports missing declarations", async () => {
	const installedSource = await pack("1.0.0");
	const { packages } = await manager();
	expect(await packages.install(installedSource)).toMatchObject({ status: "installed" });
	const { packages: offline, settingsManager } = await manager({ offline: true });
	settingsManager.setPackages([installedSource, "npm:missing-fixture", "npm:../invalid"]);
	settingsManager.setProjectPackages(["npm:private-project"]);
	await settingsManager.flush();
	const execute = vi.spyOn(processes, "execFileCaptured");
	expect(await offline.install("git:example.invalid/owner/repo")).toMatchObject({ status: "offline" });
	expect(await offline.install(installedSource)).toMatchObject({ status: "unchanged" });
	expect((await offline.update()).results).toMatchObject([
		{ status: "offline" },
		{ status: "offline" },
		{ status: "offline" },
	]);
	expect(await offline.resolveAll({ projectTrusted: false })).toMatchObject({
		resources: [{ kind: "extensions" }],
		diagnostics: [
			{ source: "npm:../invalid" },
			{ source: "npm:missing-fixture", message: "Configured package is missing" },
		],
	});
	expect((await offline.resolveAll({ projectTrusted: true })).diagnostics).toHaveLength(3);
	expect(execute).not.toHaveBeenCalled();
}, 30_000);

it("cleans failed installs and preserves the previous version after a failed update", async () => {
	const { packages } = await manager();
	const source = `npm:file:${join(dir, "missing.tgz")}`;
	expect(await packages.install(source)).toMatchObject({ status: "error", message: expect.stringContaining("failed") });
	expect(await readdir(store)).toEqual([]);
	expect((await packages.list()).packages).toEqual([]);
	const gitSource = `git:${pathToFileURL(join(dir, "missing.git")).href}`;
	expect(await packages.install(gitSource)).toMatchObject({
		status: "error",
		message: expect.stringContaining("git failed"),
	});
	expect(await readdir(store)).toEqual([]);

	const fixture = await pack("1.0.0");
	const installed = await packages.install(fixture);
	expect(installed).toMatchObject({ status: "installed" });
	if (!installed.installedPath) throw new Error("Missing installed path");
	await rm(join(dir, "fixture.tgz"));
	expect((await packages.update(fixture)).results).toMatchObject([{ status: "error" }]);
	expect(await readFile(join(installed.installedPath, "index.js"), "utf8")).toContain("1.0.0");
	expect(events).toContainEqual(expect.objectContaining({ action: "update", type: "error" }));
}, 30_000);

it("rolls back a new package when settings cannot save the declaration", async () => {
	const source = await pack("1.0.0");
	const settingsManager = SettingsManager.fromStorage({
		withLock(scope, update) {
			if (update(undefined) !== undefined) throw new Error(`${scope} settings are read-only`);
		},
	});
	const packages = new PackageManager({ cwd, agentDir, settingsManager });
	expect(await packages.install(source)).toMatchObject({
		status: "error",
		message: expect.stringContaining("read-only"),
	});
	expect(await readdir(store)).toEqual([]);
}, 30_000);

it("validates the source before any subprocess is started", async () => {
	const execute = vi.spyOn(processes, "execFileCaptured");
	const { packages } = await manager();
	for (const source of [
		"npm:foo@--help",
		"git:example.org/owner/../repo",
		"git:example.org/owner/repo@main;echo",
		"npm:@scope/../bad",
	]) {
		expect(await packages.install(source)).toMatchObject({ status: "error", source });
	}
	expect(execute).not.toHaveBeenCalled();
});

it("serializes concurrent installs across managers without duplicate npm work or lost settings", async () => {
	const source = await pack("1.0.0");
	const first = await manager();
	const second = await manager();
	await write(join(cwd, "local.ts"), "");
	const execute = vi.spyOn(processes, "execFileCaptured");
	const results = await Promise.all([
		first.packages.install(source),
		second.packages.install(source),
		second.packages.install("./local.ts"),
	]);
	expect(
		results
			.slice(0, 2)
			.map(({ status }) => status)
			.sort(),
	).toEqual(["installed", "unchanged"]);
	expect(results[0]?.installedPath).toBe(results[1]?.installedPath);
	expect(results[2]).toMatchObject({ status: "installed" });
	expect(execute).toHaveBeenCalledTimes(1);
	expect((await first.packages.list()).packages.map((entry) => entry.source)).toEqual(
		expect.arrayContaining([source, join(cwd, "local.ts")]),
	);
	expect((await first.packages.list()).packages).toHaveLength(2);
}, 30_000);

it("Resolution and restart see a complete installation across each interrupted publication step", async () => {
	const { source, publish } = await gitFixture();
	const { packages, settingsManager } = await manager();
	const original = await packages.install(source);
	expect(original).toMatchObject({ status: "installed" });
	if (process.platform === "win32") {
		if (!original.installedPath) throw new Error("Missing installed Git checkout");
		const oldSelector = dirname(dirname(original.installedPath));
		const identity = parsePackageSource(source, cwd).identity;
		const hash = (value: string) => createHash("sha256").update(value).digest("hex");
		const fullSelector = join(store, hash(identity), hash(""));
		// Recreate the published layout used by previous Windows versions.
		await mkdir(dirname(fullSelector));
		await rename(oldSelector, fullSelector);
		await rm(dirname(oldSelector), { recursive: true });
	}
	await publish("second");
	async function content(reader: PackageManager) {
		const { resources, diagnostics } = await reader.resolveAll();
		expect(diagnostics).toEqual([]);
		const extension = resources[0];
		if (!extension) throw new Error("Missing configured extension");
		return readFile(extension.path, "utf8");
	}
	const atomic = filesystem.writeFileAtomic;
	const observed: string[] = [];
	const pointer = vi.spyOn(filesystem, "writeFileAtomic").mockImplementation(async (path, data, options) => {
		observed.push(await content((await manager({ offline: true })).packages));
		await atomic(path, data, options);
		observed.push(await content((await manager({ offline: true })).packages));
	});
	expect((await packages.update(source)).results).toMatchObject([{ status: "updated" }]);
	expect(observed).toEqual(["first", "second"]);
	pointer.mockRestore();

	const remove = vi.spyOn(settingsManager, "setPackages").mockImplementationOnce(() => {
		throw new Error("Interrupted before removal settings commit");
	});
	expect(await packages.remove(source)).toMatchObject({ status: "error" });
	expect(await content((await manager({ offline: true })).packages)).toBe("second");
	remove.mockRestore();

	// Model a restart after settings committed and before the removal could rename the installation.
	settingsManager.setPackages([]);
	await settingsManager.flush();
	const restarted = (await manager({ offline: true })).packages;
	expect(await restarted.resolveAll()).toEqual({ resources: [], diagnostics: [] });
	expect(await readdir(store)).not.toEqual([]);
	expect(await restarted.remove(source)).toMatchObject({ status: "not-configured" });
	expect(await readdir(store)).toEqual([]);
}, 30_000);

it("Reuses a legacy Git checkout only when its origin matches the full transport and account", async () => {
	const { packages, settingsManager } = await manager({ offline: true });
	const hash = (value: string) => createHash("sha256").update(value).digest("hex");
	const legacy = join(store, hash("git:example.org/team/repo"), hash(""), "repo");
	const actual = "https://example.org/team/repo.git";
	const conflicting = "ssh://other@example.org/team/repo.git";
	await write(join(legacy, "extensions", "main.ts"), "legacy fixture");
	await write(join(dirname(legacy), ".notagent-lite-package.json"), '{"revision":"existing"}');
	// This fixture intentionally recreates the old full-hash layout on Windows.
	await command("git", ["-c", "core.longpaths=true", "init"], legacy);
	await command("git", ["remote", "add", "origin", actual], legacy);
	settingsManager.setPackages([conflicting, actual]);
	await settingsManager.flush();

	expect((await packages.list()).packages).toMatchObject([
		{ source: conflicting, installedPath: undefined },
		{ source: actual, installedPath: legacy, revision: "existing" },
	]);
	expect(await packages.remove(conflicting)).toMatchObject({ status: "removed" });
	expect((await packages.list()).packages).toMatchObject([{ source: actual, installedPath: legacy }]);
	expect(await packages.remove(actual)).toMatchObject({ status: "removed" });
	expect(await readdir(store)).toEqual([]);
});

it("runs npm through the configured command", async () => {
	const source = await pack("1.0.0");
	const npm = process.env.npm_execpath;
	if (!npm) throw new Error("npm_execpath is required when running the tests via npx");
	const wrapper = join(dir, "npm-wrapper.mjs");
	const log = join(dir, "npm-wrapper.log");
	await write(
		wrapper,
		`import { appendFileSync } from "node:fs";\nimport { spawnSync } from "node:child_process";\nappendFileSync(${JSON.stringify(log)}, process.argv[2] + "\\n");\nprocess.exit(spawnSync(process.execPath, [${JSON.stringify(npm)}, ...process.argv.slice(2)], { stdio: "inherit" }).status ?? 1);\n`,
	);
	const { packages, settingsManager } = await manager();
	settingsManager.setNpmCommand([process.execPath, wrapper]);
	expect(await packages.install(source)).toMatchObject({ status: "installed", revision: "1.0.0" });
	expect(await readFile(log, "utf8")).toBe("install\n");
}, 30_000);
