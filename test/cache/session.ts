import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach } from "vitest";
import { type Settings, SettingsManager } from "../../src/config/index.ts";
import { createSessionRuntime } from "../../src/core/index.ts";
import {
	type ExtensionMode,
	ExtensionRunner,
	type ExtensionUIContext,
	type InlineExtension,
	loadExtensions,
} from "../../src/extensions/index.ts";
import { ModelRegistry, ModelRuntime } from "../../src/models/index.ts";
import { spawnOwned } from "../../src/process/index.ts";
import { ResourceLoader } from "../../src/resources/index.ts";
import { SessionManager } from "../../src/session/index.ts";
import type { SessionShell } from "../../src/tools/index.ts";
import { type AnthropicSimulator, type Script, startAnthropicSimulator } from "./anthropic-simulator.ts";

/** The model the simulation bills: a real catalog entry of pi-ai's Anthropic provider. */
export const MODEL_ID = "claude-sonnet-4-6";

/** Simulated time per request: one generation plus one tool run. */
export const STEP_MS = 20_000;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

export interface SimulatedSessionOptions {
	script: Script;
	cwd?: string;
	folding: boolean;
	automaticFolding?: boolean;
	experimental?: Settings["experimental"];
	/** Files the scripted model reads, written into the session's working directory. */
	files: Record<string, string>;
	extensions?: InlineExtension[];
	appendSystemPrompt?: string[];
	activeTools?: string[];
	persist?: boolean;
	transcriptChanges?: boolean;
	ui?: ExtensionUIContext;
	mode?: ExtensionMode;
	shell?: SessionShell;
	loadInlineExtensions?: (cwd: string, models: ModelRuntime) => Promise<InlineExtension[]>;
}

/**
 * A real session runtime whose Anthropic provider talks to the simulation over HTTP. The redirection uses
 * the supported route: a `models.json` entry for the built-in `anthropic` provider with a `baseUrl` and an
 * API key, read by the real model runtime; pi-ai's own adapter builds and sends every request.
 */
export async function simulatedSession(options: SimulatedSessionOptions) {
	const cwd = options.cwd ?? (await mkdtemp(join(tmpdir(), "nal-cache-")));
	const simulator: AnthropicSimulator = await startAnthropicSimulator({ script: options.script, stepMs: STEP_MS });
	if (!options.cwd) cleanups.push(() => rm(cwd, { recursive: true, force: true }));
	cleanups.push(simulator.close);
	await Promise.all(Object.entries(options.files).map(([name, content]) => writeFile(join(cwd, name), content)));
	const modelsPath = join(cwd, "models.json");
	await writeFile(
		modelsPath,
		JSON.stringify({
			providers: {
				anthropic: {
					baseUrl: simulator.url,
					apiKey: "simulation-key",
					...(options.transcriptChanges
						? {
								modelOverrides: {
									[MODEL_ID]: { compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } },
								},
							}
						: {}),
				},
			},
		}),
	);
	const models = await ModelRuntime.create({ modelsPath });
	const model = models.getModel("anthropic", MODEL_ID);
	if (model === undefined) throw new Error(`pi-ai has no anthropic/${MODEL_ID}`);
	const settings = SettingsManager.inMemory({
		compaction: { enabled: false },
		contextFolding: options.folding,
		automaticFolding: options.automaticFolding,
		// Every scenario measures only what it names.
		experimental: { thenRun: false, packOutputs: false, ...options.experimental },
	});
	const shell: SessionShell = options.shell ?? {
		dialect: "bash",
		executable: process.execPath,
		version: process.version,
		run: (command, spawnOptions) => spawnOwned(process.execPath, ["-e", command], spawnOptions),
	};
	const session = options.persist ? SessionManager.create(cwd, cwd) : SessionManager.inMemory(cwd);
	const inlineExtensions = [
		...((await options.loadInlineExtensions?.(cwd, models)) ?? []),
		...(options.extensions ?? []),
	];
	const extensionsFor = async (journal: SessionManager) => {
		const load = await loadExtensions([], {
			cwd,
			inlineExtensions,
			codingAgentEntry: fileURLToPath(new URL("../../src/core/index.ts", import.meta.url)),
		});
		if (load.errors.length) throw new Error(load.errors.map(({ error }) => error).join("\n"));
		return new ExtensionRunner(load.extensions, load.runtime, cwd, journal, new ModelRegistry(models));
	};
	const base = { models, settings, shell, model };
	const create = async (journal: SessionManager) => {
		const runner = await extensionsFor(journal);
		const resources = () => new ResourceLoader({ cwd, agentDir: cwd, appendSystemPrompt: options.appendSystemPrompt });
		const runtime = await createSessionRuntime({
			...base,
			session: journal,
			activeTools: options.activeTools,
			ui: options.ui,
			mode: options.mode ?? (options.ui ? "tui" : undefined),
			resources: resources(),
			extensions: runner,
			buildGeneration: async (next: SessionManager) => ({
				...base,
				resources: resources(),
				extensions: await extensionsFor(next),
			}),
		});
		cleanups.push(() => runtime.dispose());
		return { runtime, runner };
	};
	const createRuntime = async (journal: SessionManager) => (await create(journal)).runtime;
	const { runtime, runner } = await create(session);
	return { runtime, runner, session, simulator, createRuntime, model };
}
