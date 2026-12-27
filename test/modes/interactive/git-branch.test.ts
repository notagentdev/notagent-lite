import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { watchGitBranch } from "../../../src/modes/interactive/git-branch.ts";
import { fixture } from "../../core/fixture.ts";

const git = promisify(execFile);

it("updates the branch label when Git HEAD changes", async () => {
	const { cwd } = await fixture();
	await git("git", ["init", "--quiet", "--initial-branch=before"], { cwd });
	const controller = new AbortController();
	const changed = vi.fn();
	const report = vi.fn();
	await watchGitBranch(cwd, controller.signal, changed, report);
	try {
		expect(changed).toHaveBeenLastCalledWith("before");
		await writeFile(join(cwd, ".git", "HEAD"), "ref: refs/heads/after\n");
		await vi.waitFor(() => expect(changed).toHaveBeenLastCalledWith("after"));
		expect(report).not.toHaveBeenCalled();
	} finally {
		controller.abort();
	}
});

it("reads the branch from a repository that keeps its refs in reftable files", async (context) => {
	const { cwd } = await fixture();
	const run = (...args: string[]) =>
		git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd });
	try {
		await run("init", "--quiet", "--initial-branch=before", "--ref-format=reftable");
	} catch {
		return context.skip("This Git does not know reftable");
	}
	const controller = new AbortController();
	const changed = vi.fn();
	const report = vi.fn();
	await watchGitBranch(cwd, controller.signal, changed, report);
	try {
		expect(changed).toHaveBeenLastCalledWith("before");
		await run("commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-m", "one");
		await run("switch", "--quiet", "-c", "feature/after");
		await vi.waitFor(() => expect(changed).toHaveBeenLastCalledWith("feature/after"), { timeout: 5_000 });
		await run("switch", "--quiet", "--detach");
		const commit = (await run("rev-parse", "HEAD")).stdout.slice(0, 7);
		await vi.waitFor(() => expect(changed).toHaveBeenLastCalledWith(commit), { timeout: 5_000 });
		expect(report).not.toHaveBeenCalled();
	} finally {
		controller.abort();
	}
});
