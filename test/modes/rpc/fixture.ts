import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { type FauxResponseStep, fauxProvider } from "@earendil-works/pi-ai";
import { afterEach, expect, vi } from "vitest";
import { type Settings, SettingsManager } from "../../../src/config/index.ts";
import { SessionRuntime } from "../../../src/core/index.ts";
import { ExtensionRunner, type InlineExtension, loadExtensions } from "../../../src/extensions/index.ts";
import { ModelRegistry, ModelRuntime } from "../../../src/models/index.ts";
import type { RpcCommand, RpcExtensionUIResponse, RpcOutput, RpcResponse } from "../../../src/modes/rpc/protocol.ts";
import { type RpcModeOptions, runRpcMode } from "../../../src/modes/rpc/server.ts";
import { spawnOwned } from "../../../src/process/index.ts";
import { ResourceLoader } from "../../../src/resources/index.ts";
import { SessionManager } from "../../../src/session/index.ts";
import type { ShellBackend } from "../../../src/tools/index.ts";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

export async function temporaryDirectory() {
	const cwd = await mkdtemp(join(tmpdir(), "nal-rpc-"));
	cleanup.push(() => rm(cwd, { recursive: true, force: true }));
	return cwd;
}

export async function rpcFixture(
	responses: FauxResponseStep[] = [],
	options: {
		extensions?: InlineExtension[];
		persist?: boolean;
		delayOutput?: number;
		settings?: Partial<Settings>;
		seed?: (session: SessionManager) => Promise<void>;
		rpc?: Pick<RpcModeOptions, "platform" | "ipcOnly" | "orderlyTimeoutMs" | "reportError">;
	} = {},
) {
	const cwd = await temporaryDirectory();
	const faux = fauxProvider({
		provider: "rpc-test",
		models: [{ id: "first", reasoning: true }, { id: "second" }],
	});
	faux.setResponses(responses);
	const models = await ModelRuntime.create({ providerFactories: { [faux.provider.id]: () => faux.provider } });
	await models.getAvailable(faux.provider.id);
	const model = faux.getModel();
	const shell: ShellBackend = {
		dialect: "bash",
		executable: process.execPath,
		version: process.version,
		run: (code, spawnOptions) => spawnOwned(process.execPath, ["-e", code], spawnOptions),
	};
	const session = options.persist ? SessionManager.create(cwd, cwd) : SessionManager.inMemory(cwd);
	await options.seed?.(session);
	const settings = SettingsManager.inMemory({
		compaction: { enabled: false },
		retry: { enabled: false },
		...options.settings,
	});
	const buildGeneration = async (journal: SessionManager) => {
		const { extensions, errors, runtime } = await loadExtensions([], {
			cwd,
			inlineExtensions: options.extensions,
			codingAgentEntry: fileURLToPath(new URL("../../../src/core/index.ts", import.meta.url)),
		});
		if (errors.length) throw new Error(errors.map(({ error }) => error).join("\n"));
		return {
			extensions: new ExtensionRunner(extensions, runtime, cwd, journal, new ModelRegistry(models)),
			models,
			settings,
			shell,
			resources: new ResourceLoader({ cwd, agentDir: cwd }),
		};
	};
	const runtime = new SessionRuntime({ ...(await buildGeneration(session)), session, model, buildGeneration });
	const input = new PassThrough();
	const records: RpcOutput[] = [];
	const diagnostics: string[] = [];
	const signals = new EventEmitter();
	const stdout = new Writable({
		write(frame, encoding, callback) {
			const receive = () => {
				records.push(
					JSON.parse(Buffer.isBuffer(frame) ? frame.toString("utf8") : Buffer.from(frame, encoding).toString("utf8")),
				);
				callback();
			};
			if (options.delayOutput) setTimeout(receive, options.delayOutput);
			else receive();
		},
	});
	const stderr = new Writable({
		write(frame, encoding, callback) {
			diagnostics.push(Buffer.isBuffer(frame) ? frame.toString("utf8") : Buffer.from(frame, encoding).toString("utf8"));
			callback();
		},
	});
	const done = runRpcMode(runtime, { stdin: input, stdout, stderr, signals, ...options.rpc });
	cleanup.push(async () => {
		input.end();
		signals.emit((options.rpc?.platform ?? process.platform) === "win32" ? "SIGBREAK" : "SIGTERM");
		await done;
	});

	let nextId = 0;
	async function waitFor<Record extends RpcOutput>(predicate: (record: RpcOutput) => record is Record): Promise<Record>;
	async function waitFor(predicate: (record: RpcOutput) => boolean): Promise<RpcOutput>;
	async function waitFor(predicate: (record: RpcOutput) => boolean): Promise<RpcOutput> {
		return vi.waitFor(
			() => {
				const record = records.find(predicate);
				expect(record).toBeDefined();
				if (!record) throw new Error("RPC record did not arrive");
				return record;
			},
			{ interval: 5, timeout: 3_000 },
		);
	}
	function response(id: string) {
		return waitFor((record): record is RpcResponse => record.type === "response" && record.id === id);
	}
	function send(frame: RpcCommand | RpcExtensionUIResponse) {
		input.write(`${JSON.stringify(frame)}\n`);
	}
	async function request(frame: RpcCommand) {
		const id = frame.id ?? `request-${++nextId}`;
		send({ ...frame, id });
		return response(id);
	}
	return { cwd, done, input, records, runtime, faux, diagnostics, signals, send, request, response, waitFor };
}
