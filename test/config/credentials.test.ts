import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createModels, type OAuthCredential } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConfigValueResolver, FileCredentialStore, getAgentPaths } from "../../src/config/index.ts";
import { posixOnly } from "../platform.ts";

const expired: OAuthCredential = { type: "oauth", access: "expired", refresh: "old-token", expires: 0 };
const fresh: OAuthCredential = { type: "oauth", access: "fresh", refresh: "new-token", expires: 2 ** 42 };
const saved = { type: "api_key", key: "saved" } as const;

let dir: string;
let agent: string;
let auth: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "nal-auth-"));
	agent = join(dir, "agent");
	auth = getAgentPaths(agent).auth;
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

function modelsFor(store: FileCredentialStore, refresh: (credential: OAuthCredential) => Promise<OAuthCredential>) {
	const models = createModels({ credentials: store });
	models.setProvider({
		...fauxProvider({ provider: "oauth" }).provider,
		auth: {
			oauth: {
				name: "Test OAuth",
				login: async () => expired,
				refresh,
				toAuth: async ({ access }) => ({ apiKey: access }),
			},
		},
	});
	return models;
}

it("initializes auth with private modes and retains both concurrent first writes", async () => {
	const first = new FileCredentialStore(agent);
	const second = new FileCredentialStore(agent);
	expect(await first.read("missing")).toBeUndefined();
	await Promise.all([first.modify("one", async () => saved), second.modify("two", async () => saved)]);
	expect(await first.list()).toEqual(
		expect.arrayContaining([
			{ providerId: "one", type: "api_key" },
			{ providerId: "two", type: "api_key" },
		]),
	);
	if (process.platform !== "win32") {
		expect((await stat(dirname(auth))).mode & 0o777).toBe(0o700);
		expect((await stat(auth)).mode & 0o777).toBe(0o600);
	}
});

it("rechecks expiry through pi-ai under the same-provider lock and commits only one refresh", async () => {
	const first = new FileCredentialStore(agent);
	const second = new FileCredentialStore(agent);
	await first.modify("oauth", async () => expired);
	const started = Promise.withResolvers<void>();
	const waiting = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const refresh = vi.fn(async () => {
		started.resolve();
		await finish.promise;
		return fresh;
	});
	const originalModify = second.modify.bind(second);
	vi.spyOn(second, "modify").mockImplementation((...args) => {
		const call = originalModify(...args);
		waiting.resolve();
		return call;
	});
	const firstRequest = modelsFor(first, refresh).getAuth("oauth");
	let secondRequest: ReturnType<ReturnType<typeof modelsFor>["getAuth"]> | undefined;
	try {
		await started.promise;
		secondRequest = modelsFor(second, refresh).getAuth("oauth");
		await waiting.promise;
	} finally {
		finish.resolve();
	}
	expect((await firstRequest)?.auth.apiKey).toBe("fresh");
	expect((await secondRequest)?.auth.apiKey).toBe("fresh");
	expect(refresh).toHaveBeenCalledTimes(1);
	expect(await second.read("oauth")).toEqual(fresh);
});

it("allows a different provider to read and write while OAuth is refreshing", async () => {
	const first = new FileCredentialStore(agent);
	const second = new FileCredentialStore(agent);
	await first.modify("oauth", async () => expired);
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const request = modelsFor(first, async () => {
		started.resolve();
		await finish.promise;
		return fresh;
	}).getAuth("oauth");
	try {
		await started.promise;
		await second.modify("other", async () => saved);
		expect(await second.read("other")).toEqual(saved);
		expect(await second.read("oauth")).toEqual(expired);
	} finally {
		finish.resolve();
	}
	await request;
	expect(await first.read("other")).toEqual(saved);
	expect(await first.read("oauth")).toEqual(fresh);
});

it("waits on close for an admitted refresh after its caller aborts and rejects later mutations", async () => {
	const store = new FileCredentialStore(agent);
	await store.modify("oauth", async () => expired);
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const controller = new AbortController();
	const request = modelsFor(store, async () => {
		started.resolve();
		await finish.promise;
		return fresh;
	}).getAuth("oauth", { signal: controller.signal });
	await started.promise;
	controller.abort();
	await expect(request).rejects.toMatchObject({ name: "AbortError" });
	let closed = false;
	const closing = store.close().then(() => {
		closed = true;
	});
	try {
		await expect(store.modify("another", async () => saved)).rejects.toThrow("closed");
		await expect(store.delete("oauth")).rejects.toThrow("closed");
		expect(closed).toBe(false);
	} finally {
		finish.resolve();
	}
	await closing;
	expect(await new FileCredentialStore(agent).read("oauth")).toEqual(fresh);
});

it("cancels credential modifications waiting for a provider lock without calling the update", async () => {
	const store = new FileCredentialStore(agent);
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const first = store.modify("provider", async () => {
		started.resolve();
		await finish.promise;
		return saved;
	});
	try {
		await started.promise;
		const controller = new AbortController();
		const update = vi.fn(async () => saved);
		const waiting = store.modify("provider", update, { signal: controller.signal });
		controller.abort();
		await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
		expect(update).not.toHaveBeenCalled();
	} finally {
		finish.resolve();
		await first;
	}
});

it("imports only missing pi credentials and keeps the runtime key transient and provider-scoped", async () => {
	const store = new FileCredentialStore(agent);
	const piDir = join(dir, "pi");
	await mkdir(piDir);
	const piAuth = join(piDir, "auth.json");
	const content = JSON.stringify({ local: { type: "api_key", key: "pi-key" }, new: expired });
	await writeFile(piAuth, content);
	await store.modify("local", async () => saved);
	store.setRuntimeApiKey("local", "runtime");
	expect(await store.importPiCredentials(piAuth)).toEqual(["new"]);
	expect(await store.importPiCredentials(piAuth)).toEqual([]);
	expect(await store.read("local")).toEqual({ type: "api_key", key: "runtime" });
	expect(await store.read("new")).toEqual(expired);
	expect(await new FileCredentialStore(agent).read("local")).toEqual(saved);
	expect(await readFile(piAuth, "utf8")).toBe(content);
	store.removeRuntimeApiKey("local");
	expect(await store.read("local")).toEqual(saved);
	await store.delete("new");
	expect(await store.read("new")).toBeUndefined();
});

it("resolves stored key references on lookup and leaves list output free of keys", async () => {
	const resolver = new ConfigValueResolver({ cwd: dir, env: { TOKEN: "global" } });
	const store = new FileCredentialStore(agent, resolver);
	const resolve = vi.spyOn(resolver, "resolve");
	await store.modify("provider", async () => ({ type: "api_key", key: "$TOKEN", env: { TOKEN: "local" } }));
	expect(await store.list()).toEqual([{ providerId: "provider", type: "api_key" }]);
	expect(resolve).not.toHaveBeenCalled();
	expect(await store.read("provider")).toMatchObject({ key: "local" });
	expect(await readFile(auth, "utf8")).toContain("$TOKEN");
});

it("commits a direct modification when its signal aborts after entering the callback", async () => {
	const store = new FileCredentialStore(agent);
	const controller = new AbortController();
	const modification = store.modify(
		"oauth",
		async () => {
			controller.abort();
			return fresh;
		},
		{ signal: controller.signal },
	);
	await expect(modification).resolves.toEqual(fresh);
	expect(await store.read("oauth")).toEqual(fresh);
});

it("reports corrupt credentials without overwriting the file or invoking updates", async () => {
	const store = new FileCredentialStore(agent);
	await mkdir(agent);
	const content = '{"other":{"type":"oauth","access":"incomplete"}}';
	await writeFile(auth, content);
	const update = vi.fn(async () => saved);
	await expect(store.modify("provider", update)).rejects.toThrow("Invalid credential for provider other");
	expect(update).not.toHaveBeenCalled();
	expect(await readFile(auth, "utf8")).toBe(content);
});

it("redacts the contents of malformed auth JSON from parse errors", async () => {
	const store = new FileCredentialStore(agent);
	await mkdir(agent);
	await writeFile(auth, "malformed-secret");
	const read = store.read("provider");
	await expect(read).rejects.toThrow("Invalid credential JSON");
	await expect(read).rejects.not.toThrow("malformed-secret");
});

posixOnly("requires POSIX group and world permission bits").test(
	"An existing group- or world-readable credential file is rejected or made private",
	async () => {
		await mkdir(agent);
		await writeFile(auth, JSON.stringify({ fixture: saved }));
		await chmod(auth, 0o644);
		const emit = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
		try {
			await expect(new FileCredentialStore(agent).read("fixture")).resolves.toEqual(saved);
			expect((await stat(auth)).mode & 0o777).toBe(0o600);
			expect(emit).toHaveBeenCalledWith(expect.stringContaining(auth), { code: "NOTAGENT_LITE_AUTH_PERMISSIONS" });
		} finally {
			emit.mockRestore();
		}
	},
);

it("Credential helpers receive record-specific environments and report a nonzero exit safely", async () => {
	const windows = process.platform === "win32";
	const echo = windows ? "!Write-Output $env:NOTAGENT_LITE_TEST_TOKEN" : '!printf "%s" "$NOTAGENT_LITE_TEST_TOKEN"';
	const fail = windows ? "!Write-Output sensitive; exit 2" : "!printf sensitive >&2; exit 2";
	const store = new FileCredentialStore(agent);
	for (const [id, key] of [
		["first", echo],
		["second", echo],
		["failed", fail],
	] as const) {
		await store.modify(id, async () => ({ type: "api_key", key, env: { NOTAGENT_LITE_TEST_TOKEN: id } }));
	}
	expect((await store.read("first"))?.key).toBe("first");
	expect((await store.read("second"))?.key).toBe("second");
	await expect(store.read("failed")).rejects.toThrow(/^Configured credential helper failed \(exit 2\)$/);
});

it("reads and updates a selected credential without validating unrelated records", async () => {
	await mkdir(agent);
	await writeFile(auth, JSON.stringify({ provider: saved, malformed: { type: "oauth" } }), { mode: 0o600 });
	const store = new FileCredentialStore(agent, undefined, { isolatedProvider: true });
	await expect(store.read("provider")).resolves.toEqual(saved);
	await expect(store.modify("provider", async () => fresh)).resolves.toEqual(fresh);
	expect(JSON.parse(await readFile(auth, "utf8"))).toEqual({ provider: fresh, malformed: { type: "oauth" } });
	await expect(store.list()).rejects.toThrow("Invalid credential for provider malformed");
});
