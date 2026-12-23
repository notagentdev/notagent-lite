import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ChangeRecorder } from "../../../src/tools/shell/change-recorder.ts";
import { movesWorkingTree, onlyReads } from "../../../src/tools/shell/command-kind.ts";

let scratch: string;
let root: string;
let recorder: ChangeRecorder;

function git(...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
		cwd: root,
		encoding: "utf8",
	});
}

const file = (name: string) => join(root, name);
const write = (name: string, content: string | Buffer) => writeFileSync(file(name), content);

/** Records what `change` does as if the shell had run `command`. */
async function record(change: () => void, command = "edit.sh", cwd = root) {
	const tracker = await recorder.begin(command, cwd);
	if (!tracker) throw new Error("Nothing was tracked");
	change();
	return tracker.finish();
}

beforeEach(() => {
	scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "change-recorder-")));
	// The recorder removes its private directories when the process exits, which a test worker never reaches.
	for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, scratch);
	root = join(scratch, "repository");
	mkdirSync(root);
	recorder = new ChangeRecorder();
	git("init", "-q");
	git("config", "core.autocrlf", "false");
	write("a.txt", "one\ntwo\nthree\n");
	write("gone.txt", "bye\n");
	write(".gitignore", "ignored/\n");
	git("add", ".");
	git("commit", "-qm", "first");
});

afterEach(async () => {
	vi.unstubAllEnvs();
	// A snapshot that nobody waits for any more goes on for a moment and writes into the directory or holds it.
	await vi.waitFor(() => rmSync(scratch, { recursive: true, force: true }), { timeout: 9_000, interval: 100 });
});

describe("ChangeRecorder", () => {
	test("lists modified, created and deleted files with counts and display diffs", async () => {
		const changes = await record(() => {
			write("a.txt", "one\n2\nthree\nfour\n");
			write("new ü.txt", "hello\n");
			rmSync(file("gone.txt"));
		});
		expect(changes).toEqual({
			files: [
				{
					path: expect.stringMatching(/a\.txt$/),
					status: "modified",
					added: 2,
					removed: 1,
					diff: " 1 one\n-2 two\n+2 2\n 3 three\n+4 four",
				},
				{ path: expect.stringMatching(/gone\.txt$/), status: "deleted", added: 0, removed: 1, diff: "-1 bye" },
				{ path: expect.stringMatching(/new ü\.txt$/), status: "created", added: 1, removed: 0, diff: "+1 hello" },
			],
		});
	});

	test("leaves out edits from before the command, ignored files and a commit of unchanged content", async () => {
		write("a.txt", "dirty\n");
		write("untracked.txt", "x\n");
		mkdirSync(file("ignored"));
		expect(
			await record(() => {
				write("ignored/log", "x");
				git("add", ".");
				git("commit", "-qm", "second");
			}),
		).toBeUndefined();
		const changes = await record(() => {
			appendFileSync(file("untracked.txt"), "y\n");
			git("commit", "-qam", "third");
		});
		expect(changes?.files).toMatchObject([{ added: 1, removed: 0, diff: " 1 x\n+2 y" }]);
	});

	test("does not touch the repository", async () => {
		write("a.txt", "dirty\n");
		const state = () => [readFileSync(file(".git/index")).toString("hex"), git("count-objects", "-v")];
		const before = state();
		await record(() => write("b.txt", "b\n"));
		expect(state()).toEqual(before);
	});

	test("does not run the repository's clean filters", async () => {
		git("config", "filter.mark.clean", "touch filter-ran; cat");
		git("config", "filter.mark.required", "true");
		write(".gitattributes", "*.big filter=mark\n");
		const changes = await record(() => write("x.big", "raw\n"));
		expect(changes?.files).toMatchObject([{ status: "created", diff: "+1 raw" }]);
		expect(() => readFileSync(file("filter-ran"))).toThrow("ENOENT");
	});

	test("caps the list and leaves out the diff of binary and very large changes", async () => {
		const changes = await record(() => {
			write("0.bin", Buffer.from([0, 1, 2, 0]));
			write("1.txt", "line\n".repeat(401));
			for (let index = 2; index < 13; index++) write(`x${index}.txt`, "x\n");
		});
		expect(changes?.files).toHaveLength(10);
		expect(changes?.moreFiles).toBe(3);
		expect(changes?.files[0]).toEqual({ path: expect.stringMatching(/0\.bin$/), status: "created" });
		expect(changes?.files[1]).toEqual({
			path: expect.stringMatching(/1\.txt$/),
			status: "created",
			added: 401,
			removed: 0,
		});
	});

	test("marks a git step", async () => {
		git("switch", "-qc", "other");
		write("a.txt", "other\n");
		git("commit", "-qam", "other");
		const changes = await record(() => git("switch", "-q", "-"), "git switch -");
		expect(changes).toMatchObject({ gitStep: true, files: [{ status: "modified", added: 3, removed: 1 }] });
		expect(changes?.files[0]?.diff).toContain("-1 other");
	});

	test("marks commands that overlap", async () => {
		const [first, second] = await Promise.all([recorder.begin("a.sh", root), recorder.begin("b.sh", root)]);
		write("a.txt", "x\n");
		expect(await first?.finish()).toMatchObject({ shared: true });
		expect(await second?.finish()).toMatchObject({ shared: true });
		expect((await record(() => write("a.txt", "y\n")))?.shared).toBeUndefined();
	});

	test("works from a subdirectory, in a repository without an index and with a nested empty repository", async () => {
		mkdirSync(file("sub"));
		expect((await record(() => write("a.txt", "x\n"), "edit.sh", file("sub")))?.files).toHaveLength(1);
		rmSync(file(".git"), { recursive: true });
		git("init", "-q");
		recorder = new ChangeRecorder();
		git("init", "-q", "nested");
		expect((await record(() => write("fresh.txt", "x\n")))?.files).toMatchObject([{ status: "created" }]);
	});

	test("ignores inherited variables that point at another repository", async () => {
		vi.stubEnv("GIT_DIR", join(tmpdir(), "elsewhere"));
		vi.stubEnv("GIT_INDEX_FILE", join(tmpdir(), "elsewhere-index"));
		const tracker = await recorder.begin("edit.sh", root);
		write("a.txt", "x\n");
		expect((await tracker?.finish())?.files).toHaveLength(1);
	});

	test("tracks nothing outside a repository, for reading commands and after an abort", async () => {
		const outside = mkdtempSync(join(tmpdir(), "no-repository-"));
		try {
			expect(await recorder.begin("edit.sh", outside)).toBeUndefined();
		} finally {
			rmSync(outside, { recursive: true });
		}
		expect(await recorder.begin("cat a.txt", root)).toBeUndefined();
		expect(await recorder.begin("edit.sh", root, AbortSignal.abort())).toBeUndefined();
		const tracker = await recorder.begin("edit.sh", root);
		write("a.txt", "x\n");
		expect(await tracker?.finish(AbortSignal.abort())).toBeUndefined();
	});
});

test.each([
	["cat a.txt | head -5", true],
	["cd src && rg 'a > b' 2>/dev/null; ls -la", true],
	["sed -n '1,5p' a.txt", true],
	["git -C /x --no-pager log --oneline -3 && git status", true],
	["find . -name '*.ts'", true],
	["sed -n -e '/a/,/b/p' a.txt; echo '---'; sed 's/a/w b/g;$d' 'my file'", true],
	["sed '1w out.txt' in.txt", false],
	["sed -n 's/a/b/w out.txt' in.txt", false],
	["sed 's/a/b/e' in.txt", false],
	["sed '5p\nw out.txt' in.txt", false],
	["sed 5p in.txt -e 'w out.txt'", false],
	["echo it\\'s > f; echo 'a'", false],
	['echo "a\\"b" > f; echo "c"', false],
	["echo \"$name's\" > f; echo 'a'", false],
	['find . "-delete"', false],
	["cat > a.txt <<'EOF'\nx\nEOF", false],
	["sed -i '' 's/a/b/' a.txt", false],
	["sed -Ei s/a/b/ a.txt", false],
	["find . -name x -delete", false],
	["echo $(rm a)", false],
	['echo "$(rm a)"', false],
	["cat a | tee b", false],
	["sort -o a a", false],
	["git diff --output=x", false],
	["git commit -m x", false],
	["npm test", false],
])("knows whether a command only reads: %s", (command, expected) => {
	expect(onlyReads(command)).toBe(expected);
});

test.each([
	["git switch -c x && python3 edit.py", true],
	["git -C /x -c a=b stash", true],
	["git commit -m 'merge the reset'", false],
	["git add . && git diff", false],
	["npm run checkout", false],
])("knows a git step that moves the working tree: %s", (command, expected) => {
	expect(movesWorkingTree(command)).toBe(expected);
});
