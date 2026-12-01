// Pre-commit hook: raises the patch version in package.json and package-lock.json by one and stages both files,
// so every commit carries a new version. A commit that already changes the version keeps that version.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const files = ["package.json", "package-lock.json"] as const;
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });
const skip = (reason: string): never => {
	process.stderr.write(`bump-version: ${reason}; version unchanged\n`);
	process.exit(0);
};

const unstaged = git("diff", "--name-only", "--", ...files).trim();
if (unstaged) skip(`unstaged changes in ${unstaged.split("\n").join(", ")}`);

let previous: string | undefined;
try {
	previous = JSON.parse(git("show", "HEAD:package.json")).version;
} catch {
	skip("no previous commit");
}
const staged: string = JSON.parse(git("show", ":package.json")).version;
if (staged !== previous) process.exit(0);

const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(staged);
if (!match) skip(`"${staged}" is not a plain major.minor.patch version`);
const [, major, minor, patch] = match as RegExpExecArray;
const next = `${major}.${minor}.${Number(patch) + 1}`;

for (const file of files) {
	const data = JSON.parse(readFileSync(file, "utf8"));
	data.version = next;
	if (file === "package-lock.json" && data.packages?.[""]) data.packages[""].version = next;
	writeFileSync(file, `${JSON.stringify(data, null, "\t")}\n`);
}
git("add", "--", ...files);
process.stderr.write(`bump-version: ${staged} -> ${next}\n`);
