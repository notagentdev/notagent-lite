import { createHash } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import { createFileAtomic, writeFileAtomic } from "../fs/index.ts";
import { formatJson, isRecord, parseJsonObject, readOptionalFile, withFileLock } from "./files.ts";
import { getAgentPaths, getPiAgentDir } from "./paths.ts";
import { ConfigValueResolver } from "./resolve-value.ts";

function isCredential(value: unknown): value is Credential {
	if (!isRecord(value)) return false;
	if (value.type === "api_key") {
		return (
			(value.key === undefined || typeof value.key === "string") &&
			(value.env === undefined ||
				(isRecord(value.env) && Object.values(value.env).every((entry) => typeof entry === "string")))
		);
	}
	return (
		value.type === "oauth" &&
		typeof value.access === "string" &&
		typeof value.refresh === "string" &&
		typeof value.expires === "number" &&
		Number.isFinite(value.expires)
	);
}

export async function readPrivateFile(path: string, signal?: AbortSignal): Promise<string | undefined> {
	signal?.throwIfAborted();
	try {
		const file = await open(path, "r");
		try {
			if (process.platform !== "win32" && ((await file.stat()).mode & 0o077) !== 0) {
				await file.chmod(0o600);
				process.emitWarning(`Made readable credential file private: ${path}`, {
					code: "NOTAGENT_LITE_AUTH_PERMISSIONS",
				});
			}
			return await file.readFile({ encoding: "utf8", signal });
		} finally {
			await file.close();
		}
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

async function readCredentialDocument(
	path: string,
	signal?: AbortSignal,
	external = false,
): Promise<Map<string, unknown> | undefined> {
	const data = await (external ? readOptionalFile(path, signal) : readPrivateFile(path, signal));
	if (data === undefined) return undefined;
	try {
		return new Map(Object.entries(parseJsonObject(data)));
	} catch (error) {
		// JSON parser errors can include snippets from the credential file.
		if (!(error instanceof Error)) throw error;
		throw new Error(`Invalid credential JSON in ${path}`);
	}
}

function checkedCredential(path: string, id: string, value: unknown): Credential {
	if (!isCredential(value)) throw new Error(`Invalid credential for provider ${id} in ${path}`);
	return value;
}

function allCredentials(path: string, document: ReadonlyMap<string, unknown>) {
	return new Map(Array.from(document, ([id, value]) => [id, checkedCredential(path, id, value)]));
}

export class FileCredentialStore implements CredentialStore {
	private readonly path: string;
	private readonly dir: string;
	private readonly resolver: ConfigValueResolver;
	private readonly isolatedProvider: boolean;
	private readonly overrides = new Map<string, string>();
	private readonly pending = new Set<Promise<unknown>>();
	private closed = false;

	constructor(
		agentDir: string,
		resolver = new ConfigValueResolver({ cwd: process.cwd() }),
		options: { isolatedProvider?: boolean } = {},
	) {
		this.resolver = resolver;
		this.isolatedProvider = options.isolatedProvider ?? false;
		this.path = getAgentPaths(resolve(agentDir)).auth;
		this.dir = dirname(this.path);
	}

	setRuntimeApiKey(providerId: string, key: string): void {
		if (this.closed) throw new Error("Credential store is closed");
		this.overrides.set(providerId, key);
	}

	removeRuntimeApiKey(providerId: string): void {
		if (this.closed) throw new Error("Credential store is closed");
		this.overrides.delete(providerId);
	}

	hasRuntimeApiKey(providerId: string): boolean {
		return this.overrides.has(providerId);
	}

	private async load(signal?: AbortSignal): Promise<Map<string, unknown>> {
		const entries = await readCredentialDocument(this.path, signal);
		if (entries) return entries;
		await mkdir(this.dir, { recursive: true, mode: 0o700 });
		await createFileAtomic(this.path, "{}\n", { mode: 0o600, signal });
		const initialized = await readCredentialDocument(this.path, signal);
		if (!initialized) throw new Error(`Credential file disappeared during initialization: ${this.path}`);
		return initialized;
	}

	async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
		options?.signal?.throwIfAborted();
		const key = this.overrides.get(providerId);
		if (key !== undefined) return { type: "api_key", key };
		const value = (await readCredentialDocument(this.path, options?.signal))?.get(providerId);
		const credential = value === undefined ? undefined : checkedCredential(this.path, providerId, value);
		if (credential?.type !== "api_key" || !credential.key) return credential;
		return { ...credential, key: await this.resolver.resolve(credential.key, options?.signal, credential.env) };
	}

	async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
		options?.signal?.throwIfAborted();
		const document = await readCredentialDocument(this.path, options?.signal);
		const entries = document ? allCredentials(this.path, document) : new Map<string, Credential>();
		for (const providerId of this.overrides.keys()) entries.set(providerId, { type: "api_key" });
		return Array.from(entries, ([providerId, credential]) => ({ providerId, type: credential.type }));
	}

	private admit<T>(operation: () => Promise<T>): Promise<T> {
		if (this.closed) return Promise.reject(new Error("Credential store is closed"));
		const pending = operation();
		this.pending.add(pending);
		const settled = () => this.pending.delete(pending);
		void pending.then(settled, settled);
		return pending;
	}

	private async transact(
		providerId: string,
		update: (current: Credential | undefined) => Promise<Credential | undefined | null>,
		signal?: AbortSignal,
	): Promise<Credential | undefined> {
		signal?.throwIfAborted();
		await mkdir(this.dir, { recursive: true, mode: 0o700 });
		const providerLock = join(this.dir, `auth-${createHash("sha256").update(providerId).digest("hex")}`);
		return withFileLock(
			providerLock,
			async (checkProvider) => {
				const document = await this.load(signal);
				const value = document.get(providerId);
				const current = this.isolatedProvider
					? value === undefined
						? undefined
						: checkedCredential(this.path, providerId, value)
					: allCredentials(this.path, document).get(providerId);
				signal?.throwIfAborted();
				const next = await update(current);
				if (next === undefined) return current;
				if (next === null && current === undefined) return undefined;

				// Hold the file-wide lock only during commit. Other providers may have changed on disk
				// while this provider was refreshing. Cancellation no longer applies once update starts.
				return withFileLock(this.path, async (checkFile) => {
					const entries = await this.load();
					if (!this.isolatedProvider) allCredentials(this.path, entries);
					if (next === null) entries.delete(providerId);
					else entries.set(providerId, next);
					await writeFileAtomic(this.path, formatJson(Object.fromEntries(entries)), {
						mode: 0o600,
						beforeRename: async () => {
							await checkProvider();
							await checkFile();
						},
					});
					if (current?.type === "api_key" && current.key) this.resolver.invalidate(current.key);
					if (next?.type === "api_key" && next.key) this.resolver.invalidate(next.key);
					return next ?? undefined;
				});
			},
			signal,
		);
	}

	modify(
		providerId: string,
		fn: (current: Credential | undefined) => Promise<Credential | undefined>,
		options?: AuthOperationOptions,
	): Promise<Credential | undefined> {
		return this.admit(() => this.transact(providerId, fn, options?.signal));
	}

	delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
		return this.admit(async () => {
			await this.transact(providerId, async () => null, options?.signal);
			this.overrides.delete(providerId);
		});
	}

	importPiCredentials(source = join(getPiAgentDir(), "auth.json")): Promise<string[]> {
		return this.admit(async () => {
			const document = await readCredentialDocument(source, undefined, true);
			if (!document) return [];
			const entries = allCredentials(source, document);
			const imported: string[] = [];
			for (const [providerId, credential] of entries) {
				const stored = await this.transact(providerId, async (current) => (current ? undefined : credential));
				if (stored === credential) imported.push(providerId);
			}
			return imported;
		});
	}

	/** Stop admitting mutations and wait for any already-admitted commits. */
	async close(): Promise<void> {
		this.closed = true;
		await Promise.allSettled(this.pending);
	}
}
