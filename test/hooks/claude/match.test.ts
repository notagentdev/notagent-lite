import { homedir } from "node:os";
import { expect, test } from "vitest";
import { matches, matchesCommand, splitShell } from "../../../src/hooks/claude/match.ts";
import { matchesCondition, matchesPath } from "../../../src/hooks/claude/tools.ts";

test.each([
	[undefined, ["Bash"], true],
	["", ["Bash"], true],
	["*", ["Bash"], true],
	["Bash", ["Bash"], true],
	["Bas", ["Bash"], false],
	["Edit|Write", ["Write"], true],
	["Edit, Write", ["Write"], true],
	["mcp__memory", ["mcp__memory__read"], false],
	["mcp__memory__.*", ["mcp__memory__read"], true],
	["^Note", ["NotebookEdit"], true],
	["(", ["Bash"], false],
	["bash", ["Bash", "bash"], true],
])("Tool matcher %j against %j is %j", (matcher, subjects, expected) => {
	expect(matches("PreToolUse", matcher, subjects)).toBe(expected);
});

test("Ignores a matcher on an event without matcher support, and splits file names only at |", () => {
	expect(matches("Stop", "nothing", [])).toBe(true);
	expect(matches("FileChanged", ".envrc|.env", [".env"])).toBe(true);
	expect(matches("StopFailure", "rate_limit|unknown", ["unknown"])).toBe(true);
});

test.each([
	["git *", "git push", true],
	["git *", "git", true],
	["git *", "npm test && git push", true],
	["git *", "echo $(git log)", true],
	["git *", "echo `git log`", true],
	["git *", 'echo "$(git log)"', true],
	["git *", "echo $(date)", false],
	["git push *", "echo $(date)", true],
	["rm *", "echo $(date)", false],
	["rm *", "(cd x; rm -rf y)", true],
	["rm *", "echo 'rm -rf y'", false],
	["rm *", "echo a # rm -rf y", false],
	["rm *", "FOO=bar timeout 5s nice -n 5 rm x", true],
	["rm *", "cat <<EOF\nrm x\nEOF", false],
	["rm *", "cat <<EOF\n$(rm x)\nEOF", true],
	["rm *", "ls 2>&1 | tee x &\nrm y", true],
	["npm test", "npm test", true],
	["npm test", "npm test --watch", false],
	["npm run test:*", "npm run test", true],
	["npm:*", "npm install", true],
	["ls*", "lsof", true],
	["ls *", "lsof", false],
	["* --help *", "npm --help", false],
	["rm *", "true &&", true],
	["rm *", 'echo "open', true],
	["rm *", "command -v rm", false],
	["rm *", "xargs rm x", true],
	["git push *", "timeout -k 5 10 git push origin", true],
	["git push *", "timeout -s KILL --foreground 10 git push origin", true],
	["git push *", "timeout --kill-after 5s --signal=TERM .5m git push origin", true],
	["git push *", "stdbuf -o L -e0 git push origin", true],
	["git push *", "timeout -k 5 10 git status", false],
	["rm *", "rm\t-f x", true],
	["rm *", ">/dev/null rm -f x", true],
	["rm *", "2>&1 >> log rm -f x", true],
	["rm *", "rm>/dev/null -f x", true],
	["rm *", "&>/dev/null FOO='a b' rm -f x", true],
	["rm *", '"rm" -f x', true],
	["rm *", "\\rm -f x", true],
	["rm *", "'rm -f x'", false],
	["git push *", "git  push", true],
	["git push *", "git 2>/dev/null push origin", true],
	["git push *", "git\t'push' origin", true],
	["git push *", "git > push status", false],
	["git push *", "echo 'git  push'", false],
	["echo * > *", "echo a > b", true],
	["echo a  b", "echo a  b", true],
])("Bash pattern %j against %j is %j", (pattern, command, expected) => {
	expect(matchesCommand(pattern, command, "bash")).toBe(expected);
});

test("Ignores additional spaces in PowerShell commands", () => {
	expect(matchesCommand("git push *", "git  push\torigin", "powershell")).toBe(true);
	expect(matchesCommand("git push *", "Write-Output 'git  push'", "powershell")).toBe(false);
});

test("Splits a command into its simple commands", () => {
	expect(splitShell("a 'x;y' && b | c; (d) & e")?.commands).toEqual(["a 'x;y'", "b", "c", "d", "e"]);
	expect(splitShell("a ||")).toBeUndefined();
	expect(splitShell("cat <<EOF\nno end")).toBeUndefined();
});

test.each([
	["src/**", "/p/src/a.ts", true],
	["src/**", "/p/lib/src/a.ts", false],
	["**/src/**", "/p/lib/src/a.ts", true],
	["*.ts", "/p/lib/a.ts", true],
	["./a.ts", "/p/a.ts", true],
	["./a.ts", "/p/lib/a.ts", false],
	["/a.ts", "/anchor/a.ts", true],
	["/a.ts", "/p/a.ts", false],
	["//etc/*", "/etc/hosts", true],
	["~/x/**", `${homedir()}/x/y/z`, true],
	["*.ts", "/other/a.ts", false],
])("Path pattern %j against %j is %j", (pattern, file, expected) => {
	expect(matchesPath(pattern, file, "/p", "/anchor")).toBe(expected);
});

test("Reads an if rule for our tools under their Claude Code names", () => {
	const check = (rule: string, tool: string, input: Record<string, unknown>) =>
		matchesCondition(rule, tool, input, "/p", "/p");
	expect(check("Bash(git *)", "bash", { command: "git status" })).toBe(true);
	expect(check("Edit(*.ts)", "edit", { file_path: "/p/a.ts" })).toBe(true);
	expect(check("Write(*.ts)", "edit", { file_path: "/p/a.ts" })).toBe(false);
	expect(check("Grep(TODO)", "grep", { pattern: "TODO" })).toBe(true);
	expect(check("mcp__*", "mcp__memory__read", {})).toBe(true);
	expect(check("Bash(git *) and more", "bash", { command: "git status" })).toBe(false);
});
