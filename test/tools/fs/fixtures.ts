import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";

export function filesystem() {
	let root = "";
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "bpi-filetools-"));
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});
	return () => root;
}
