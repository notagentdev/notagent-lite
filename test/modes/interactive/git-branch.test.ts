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
