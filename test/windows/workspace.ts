import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";

export function platformWorkspace() {
	let directory: string;
	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "notagent-lite Windows "));
	});
	afterEach(async () => {
		// Windows can retain handles to a fixture's working directory briefly after exit.
		if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 5 });
	});
	return () => directory;
}
