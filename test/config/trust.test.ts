import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { getAgentPaths, TrustStore } from "../../src/config/index.ts";

let dir: string;
let agent: string;
let project: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "bpi-trust-"));
	agent = join(dir, "agent");
	project = join(dir, "project");
	await mkdir(project);
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

it("gates undecided projects and resolves explicit override, stored decision, then extension result", async () => {
	const store = new TrustStore(agent);
	expect(await store.resolveProjectTrust(project)).toBeNull();
	expect(await store.isProjectTrusted(project)).toBe(false);
	expect(await store.isProjectTrusted(project, { extensionResult: { trusted: "yes" } })).toBe(true);
	expect(await store.isProjectTrusted(project)).toBe(false);
	expect(
		await store.resolveProjectTrust(project, { extensionResult: { trusted: "undecided", remember: true } }),
	).toBeNull();
	await store.setProjectTrust(project, false);
	expect(await store.isProjectTrusted(project, { extensionResult: { trusted: "yes", remember: true } })).toBe(false);
	expect(await store.isProjectTrusted(project, { trustOverride: true })).toBe(true);
	expect(await new TrustStore(agent).isProjectTrusted(project)).toBe(false);
	await store.setProjectTrust(project, null);
	expect(await store.isProjectTrusted(project, { extensionResult: { trusted: "yes", remember: true } })).toBe(true);
	expect(await new TrustStore(agent).isProjectTrusted(project)).toBe(true);
});

it("merges concurrent trust decisions and does not inherit them into other projects", async () => {
	const sibling = join(dir, "sibling");
	await mkdir(sibling);
	const first = new TrustStore(agent);
	const second = new TrustStore(agent);
	await Promise.all([first.setProjectTrust(project, true), second.setProjectTrust(sibling, false)]);
	expect(await first.isProjectTrusted(project)).toBe(true);
	expect(await second.resolveProjectTrust(sibling)).toBe(false);
	expect(await second.resolveProjectTrust(join(project, "child"))).toBeNull();
	const decisions = JSON.parse(await readFile(getAgentPaths(agent).trust, "utf8"));
	expect(Object.values(decisions).sort()).toEqual(["trusted", "untrusted"]);
});
