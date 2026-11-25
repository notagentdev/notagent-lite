import { cp, lstat, mkdir, mkdtemp, readdir, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type TestContext } from "vitest";

const project = fileURLToPath(new URL("../../", import.meta.url));
const rootInputs = [
	"package.json",
	"package-lock.json",
	"tsconfig.json",
	"tsconfig.build.json",
	"src",
	"README.md",
	"COMPATIBILITY.md",
	"NOTICE",
	"LICENSE",
	"docs",
];
const tuiInputs = [
	"package.json",
	"tsconfig.json",
	"tsconfig.build.json",
	"src",
	"native",
	"README.md",
	"PATCHES.md",
	"LICENSE",
];

async function snapshotDirectory(directory: string) {
	let entries: string[];
	try {
		entries = await readdir(directory, { recursive: true });
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
		throw error;
	}
	const paths = [directory, ...entries.sort().map((entry) => join(directory, entry))];
	return Promise.all(
		paths.map(async (path) => ({
			name: relative(project, path),
			mtimeNs: (await lstat(path, { bigint: true })).mtimeNs,
		})),
	);
}

function snapshotBuildOutputs() {
	return Promise.all([
		snapshotDirectory(join(project, "dist")),
		snapshotDirectory(join(project, "packages", "tui", "dist")),
	]);
}

async function linkDependencies(modules: string, workspace: string) {
	const installed = join(project, "node_modules");
	const entries = await readdir(installed, { withFileTypes: true });
	const dependencies = entries.filter(
		({ name }) => name !== "@notagent-lite" && (!name.startsWith(".") || name === ".bin"),
	);
	const scope = join(modules, "@notagent-lite");
	await mkdir(scope, { recursive: true });
	await Promise.all([
		...dependencies.map(async (entry) => {
			const source = join(installed, entry.name);
			const directory = entry.isDirectory() || (entry.isSymbolicLink() && (await stat(source)).isDirectory());
			await symlink(source, join(modules, entry.name), directory ? "junction" : "file");
		}),
		// npm follows this workspace link when bundling the renderer. Point it at the staged build.
		symlink(workspace, join(scope, "tui"), "junction"),
	]);
}

export async function stageRelease(test: TestContext) {
	const before = await snapshotBuildOutputs();
	const temporary = await mkdtemp(join(tmpdir(), "nal-release-"));
	test.onTestFinished(async () => {
		try {
			expect(await snapshotBuildOutputs()).toEqual(before);
		} finally {
			await rm(temporary, { recursive: true, force: true });
		}
	});

	const cwd = join(temporary, "release");
	const tui = join(cwd, "packages", "tui");
	const modules = join(cwd, "node_modules");
	const sourceTui = join(project, "packages", "tui");
	await mkdir(tui, { recursive: true });
	await Promise.all([
		...rootInputs.map((path) => cp(join(project, path), join(cwd, path), { recursive: true })),
		...tuiInputs.map((path) => cp(join(sourceTui, path), join(tui, path), { recursive: true })),
		linkDependencies(modules, tui),
	]);
	return { cwd, temporary, tui };
}
