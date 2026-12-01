import { execFileSync, execSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repo(version: string) {
	const dir = mkdtempSync(join(tmpdir(), "nal-bump-"));
	dirs.push(dir);
	const git = (...args: string[]) =>
		execFileSync(
			"git",
			["-c", "user.name=test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args],
			{ cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		);
	const write = (file: string, data: unknown) =>
		writeFileSync(join(dir, file), `${JSON.stringify(data, null, "\t")}\n`);
	const pkg = (next: string) => ({ name: "demo", version: next, private: true });
	const lock = (next: string) => ({
		name: "demo",
		version: next,
		lockfileVersion: 3,
		packages: { "": { name: "demo", version: next }, "node_modules/dep": { version: "9.9.9" } },
	});
	git("init", "-q");
	write("package.json", pkg(version));
	write("package-lock.json", lock(version));
	git("add", ".");
	git("commit", "-q", "-m", "initial");
	cpSync(join(root, "scripts/bump-version.ts"), join(dir, "scripts/bump-version.ts"));
	cpSync(join(root, ".githooks"), join(dir, ".githooks"), { recursive: true });
	// The same command npm runs on install in the checkout.
	execSync(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts.prepare, { cwd: dir });
	const committed = (file: string) => JSON.parse(git("show", `HEAD:${file}`));
	return { dir, git, write, pkg, lock, committed };
}

it("raises the patch version of both files with every commit", () => {
	const { dir, git, committed } = repo("0.1.1");
	expect(git("config", "core.hooksPath").trim()).toBe(".githooks");
	writeFileSync(join(dir, "change.txt"), "one\n");
	git("add", "change.txt");
	git("commit", "-q", "-m", "first change");
	expect(committed("package.json").version).toBe("0.1.2");
	expect(committed("package-lock.json")).toMatchObject({
		version: "0.1.2",
		packages: { "": { version: "0.1.2" }, "node_modules/dep": { version: "9.9.9" } },
	});
	writeFileSync(join(dir, "change.txt"), "two\n");
	git("add", "change.txt");
	git("commit", "-q", "-m", "second change");
	expect(committed("package.json").version).toBe("0.1.3");
	expect(git("status", "--porcelain", "--", "package.json", "package-lock.json")).toBe("");
	expect(readFileSync(join(dir, "package.json"), "utf8")).toBe(
		`${JSON.stringify({ name: "demo", version: "0.1.3", private: true }, null, "\t")}\n`,
	);
});

it("keeps a version that the commit already changes", () => {
	const { git, write, pkg, lock, committed } = repo("0.1.9");
	write("package.json", pkg("0.2.0"));
	write("package-lock.json", lock("0.2.0"));
	git("add", ".");
	git("commit", "-q", "-m", "minor release");
	expect(committed("package.json").version).toBe("0.2.0");
	expect(committed("package-lock.json").version).toBe("0.2.0");
});

it("leaves the version alone when the package files have unstaged changes", () => {
	const { dir, git, write, committed } = repo("1.0.0");
	write("package.json", { name: "demo", version: "1.0.0", private: true, description: "unstaged" });
	writeFileSync(join(dir, "change.txt"), "one\n");
	git("add", "change.txt");
	git("commit", "-q", "-m", "change");
	expect(committed("package.json")).toEqual({ name: "demo", version: "1.0.0", private: true });
	expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).description).toBe("unstaged");
});
