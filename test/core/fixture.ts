import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type FauxModelDefinition,
	type FauxResponseStep,
	fauxProvider,
	lazyStream,
	type Message,
} from "@earendil-works/pi-ai";
import { afterEach } from "vitest";
import { type Settings, SettingsManager } from "../../src/config/index.ts";
import { type CreateSessionRuntimeOptions, createSessionRuntime } from "../../src/core/index.ts";
import { ExtensionRunner, type InlineExtension, loadExtensions } from "../../src/extensions/index.ts";
import { ModelRegistry, ModelRuntime } from "../../src/models/index.ts";
import { spawnOwned } from "../../src/process/index.ts";
import { ResourceLoader } from "../../src/resources/index.ts";
import { SessionManager } from "../../src/session/index.ts";
import type { ShellBackend } from "../../src/tools/index.ts";

const dirs: string[] = [];
const sessions: { dispose(): Promise<void> }[] = [];
afterEach(async () => {
	await Promise.all(sessions.splice(0).map((session) => session.dispose()));
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

export function required<T>(value: T | undefined | null): T {
	if (value === undefined || value === null) throw new Error("Missing fixture value");
	return value;
}

interface FixtureOptions
	extends Partial<
		Omit<CreateSessionRuntimeOptions, "extensions" | "session" | "settings" | "resources" | "models" | "shell">
	> {
	extensions?: InlineExtension[];
	settings?: Partial<Settings>;
	models?: FauxModelDefinition[];
	persist?: boolean;
	tokensPerSecond?: number;
	payload?: boolean;
}

export async function fixture(responses: FauxResponseStep[] = [], options: FixtureOptions = {}) {
	const cwd = await mkdtemp(join(tmpdir(), "bpi-core-"));
	dirs.push(cwd);
	const faux = fauxProvider({
		provider: "runtime-test",
		models: options.models,
		tokensPerSecond: options.tokensPerSecond,
	});
	faux.setResponses(responses);
	const payloads: Message[][] = [];
	// Faux has no wire format or onPayload callback. Give its adapter a logical payload
	// at the same provider port so the test exercises the real runtime forwarding path.
	const provider = options.payload
		? {
				...faux.provider,
				streamSimple: (...args: Parameters<typeof faux.provider.streamSimple>) =>
					lazyStream(
						args[0],
						async () => {
							await args[2]?.onPayload?.(args[1], args[0]);
							return faux.provider.streamSimple(...args);
						},
						undefined,
						args[2]?.signal,
					),
			}
		: faux.provider;
	const models = await ModelRuntime.create({ providerFactories: { [provider.id]: () => provider } });
	const model = required(models.getModel(provider.id, faux.getModel().id));
	const settings = SettingsManager.inMemory({ compaction: { enabled: false }, ...options.settings });
	const shell: ShellBackend = {
		dialect: "bash",
		executable: process.execPath,
		version: process.version,
		run: (command, spawnOptions) => spawnOwned(process.execPath, ["-e", command], spawnOptions),
	};
	const session = options.persist ? SessionManager.create(cwd, cwd) : SessionManager.inMemory(cwd);
	const base = {
		models,
		settings,
		shell,
		model,
		resources: new ResourceLoader({ cwd, agentDir: cwd }),
	};
	const makeRunner = async (
		journal: SessionManager,
		inlineExtensions: InlineExtension[] = options.extensions ?? [],
		registryRuntime = models,
	) => {
		const load = await loadExtensions([], {
			cwd,
			inlineExtensions,
			codingAgentEntry: fileURLToPath(new URL("../../src/core/index.ts", import.meta.url)),
		});
		if (load.errors.length) throw new Error(load.errors.map(({ error }) => error).join("\n"));
		return new ExtensionRunner(load.extensions, load.runtime, cwd, journal, new ModelRegistry(registryRuntime));
	};
	const buildGeneration = async (journal: SessionManager) => ({
		...base,
		resources: new ResourceLoader({ cwd, agentDir: cwd }),
		extensions: await makeRunner(journal),
	});
	const { extensions, settings: settingOptions, models: modelOptions, ...runtimeOptions } = options;
	const runtime = await createSessionRuntime({
		...base,
		...runtimeOptions,
		session,
		extensions: await makeRunner(session),
		buildGeneration: options.buildGeneration ?? buildGeneration,
		streamOptions: {
			onPayload: (payload) => {
				if (
					typeof payload === "object" &&
					payload !== null &&
					"messages" in payload &&
					Array.isArray(payload.messages)
				) {
					payloads.push(structuredClone(payload.messages));
				}
			},
			...options.streamOptions,
		},
	});
	sessions.push(runtime);
	return { runtime, session, cwd, faux, model, models, payloads, settings, shell, buildGeneration };
}

export function text(message: Message | undefined): string {
	if (!message) return "";
	return typeof message.content === "string"
		? message.content
		: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

export function deferred() {
	return Promise.withResolvers<void>();
}
