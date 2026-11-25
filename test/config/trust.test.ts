import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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

it("keeps an empty project undecided and uses its saved decision without running extensions or defaults", async () => {
	const store = new TrustStore(agent);
	const decideWithExtensions = vi.fn();
	const defaultProjectTrust = vi.fn();
	const prompt = vi.fn();
	const options = { decideWithExtensions, defaultProjectTrust, prompt };
	expect(await store.resolve(project, options)).toMatchObject({
		decision: null,
		source: { kind: "undecided" },
		hasResources: false,
	});
	expect(await store.isProjectTrusted(project)).toBe(false);
	await expect(readFile(getAgentPaths(agent).trust)).rejects.toMatchObject({ code: "ENOENT" });
	await store.setProjectTrust(dir, true);
	expect(await store.resolveProjectTrust(project, options)).toBe(true);
	expect(decideWithExtensions).not.toHaveBeenCalled();
	expect(defaultProjectTrust).not.toHaveBeenCalled();
	expect(prompt).not.toHaveBeenCalled();
});

it("honors the invocation override before extensions and lets decisive extensions override saved decisions", async () => {
	const store = new TrustStore(agent);
	await store.setProjectTrust(project, false);
	const decideWithExtensions = vi.fn(async () => ({ trusted: "yes", remember: true }) as const);
	expect(
		await store.resolveProjectTrust(project, { hasResources: true, trustOverride: false, decideWithExtensions }),
	).toBe(false);
	expect(decideWithExtensions).not.toHaveBeenCalled();
	expect(await store.resolveProjectTrust(project, { hasResources: true, decideWithExtensions })).toBe(true);
	expect(await store.resolveProjectTrust(project)).toBe(true);
	expect(await store.resolveProjectTrust(project, { hasResources: true, extensionResult: { trusted: "no" } })).toBe(
		false,
	);
	expect(
		await store.resolveProjectTrust(project, {
			hasResources: true,
			extensionResult: { trusted: "undecided", remember: true },
		}),
	).toBe(true);
});

it("uses the closest saved decision before its parent, grandparent and the global default", async () => {
	const store = new TrustStore(agent);
	const child = join(project, "child");
	await mkdir(child);
	await store.setProjectTrust(dir, true);
	const defaultProjectTrust = vi.fn(async () => "never" as const);
	const options = { hasResources: true, defaultProjectTrust };
	expect(await store.resolve(child, options)).toMatchObject({
		decision: true,
		source: { kind: "saved", inherited: true },
	});
	await store.setProjectTrust(project, false);
	expect(await store.resolveProjectTrust(child, options)).toBe(false);
	await store.setProjectTrust(child, true);
	expect(await store.resolve(child, options)).toMatchObject({
		decision: true,
		source: { kind: "saved", inherited: false },
	});
	expect(defaultProjectTrust).not.toHaveBeenCalled();
});

it("merges concurrent trust decisions and inherits them only within each directory tree", async () => {
	const sibling = join(dir, "sibling");
	await mkdir(sibling);
	const first = new TrustStore(agent);
	const second = new TrustStore(agent);
	await Promise.all([first.setProjectTrust(project, true), second.setProjectTrust(sibling, false)]);
	expect(await first.isProjectTrusted(project)).toBe(true);
	expect(await second.resolveProjectTrust(sibling)).toBe(false);
	expect(await second.resolveProjectTrust(join(project, "child"))).toBe(true);
	expect(await second.resolveProjectTrust(dir)).toBeNull();
	const decisions = JSON.parse(await readFile(getAgentPaths(agent).trust, "utf8"));
	expect(Object.values(decisions).sort()).toEqual(["trusted", "untrusted"]);
});
