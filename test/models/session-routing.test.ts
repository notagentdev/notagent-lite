import { type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { createSessionRuntime } from "../../src/core/index.ts";
import { VIRTUAL_MODEL_STATE_ENTRY } from "../../src/models/index.ts";
import { ResourceLoader } from "../../src/resources/index.ts";
import { SessionManager } from "../../src/session/index.ts";
import { fixture, required } from "../core/fixture.ts";

for (const persist of [false, true]) {
	it.each([
		{ name: "Map", value: new Map([["counter", 1]]) },
		{ name: "BigInt", value: { counter: 9007199254740993n } },
		{ name: "ordinary JSON", value: { counter: 1 } },
	])(`preserves $name and dispatches both requests (persist=${persist})`, async ({ value }) => {
		const respond = vi.fn(() => fauxAssistantMessage("ok"));
		const { runtime, model, models } = await fixture([respond, respond], { persist });
		const states: unknown[] = [];
		models.registerVirtualModel({
			provider: "selected",
			id: "router",
			name: "Router",
			route: ({ state }) => {
				states.push(state);
				return { model, thinkingLevel: "off", state: value };
			},
		});
		await runtime.setModel(required(models.getModel("selected", "router")));
		await runtime.prompt("first");
		await runtime.prompt("second");
		expect(respond).toHaveBeenCalledTimes(2);
		expect(states).toStrictEqual([undefined, value]);
		const checkpoints = runtime.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === VIRTUAL_MODEL_STATE_ENTRY);
		expect(checkpoints).toHaveLength(1);
	});
}

it("preserves nested Map and BigInt mutations across tree navigation, forks and reopening a journal", async () => {
	const seen: (bigint | undefined)[] = [];
	const initial = 9007199254740993n;
	const { runtime, models, model } = await fixture(
		Array.from({ length: 5 }, () => fauxAssistantMessage("ok")),
		{ persist: true },
	);
	models.registerVirtualModel({
		provider: "selected",
		id: "router",
		name: "Router",
		route: ({ state }) => {
			const counts = (state as { counts: Map<string, bigint> } | undefined)?.counts ?? new Map<string, bigint>();
			seen.push(counts.get("requests"));
			counts.set("requests", (counts.get("requests") ?? initial) + 1n);
			return { model, thinkingLevel: "off", state: { counts } };
		},
	});
	const router = required(models.getModel("selected", "router"));
	await runtime.setModel(router);
	await runtime.prompt("first");
	const first = required(runtime.sessionManager.getLeafId());
	await runtime.prompt("second");
	await runtime.navigateTree(first);
	await runtime.prompt("second again");
	const path = required(runtime.sessionManager.getSessionFile());
	await runtime.fork(first, { position: "at" });
	await runtime.setModel(router);
	await runtime.prompt("fork from first");
	await runtime.switchSession(path);
	await runtime.setModel(router);
	await runtime.prompt("third");
	expect(seen).toEqual([undefined, initial + 1n, initial + 1n, initial + 1n, initial + 2n]);
	expect(runtime.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
});

it("keeps opaque extension values live without leaking them to the journal or a new session", async () => {
	const callback = () => "only in memory";
	const states: unknown[] = [];
	const { runtime, models, model } = await fixture(
		Array.from({ length: 4 }, () => fauxAssistantMessage("ok")),
		{ persist: true },
	);
	models.registerVirtualModel({
		provider: "selected",
		id: "router",
		name: "Router",
		route: ({ state }) => {
			states.push(state);
			return { model, thinkingLevel: "off", state: states.length === 1 ? { callback } : undefined };
		},
	});
	const router = required(models.getModel("selected", "router"));
	await runtime.setModel(router);
	await runtime.prompt("store");
	await runtime.prompt("read");
	await runtime.prompt("keep the last state");
	const entries = runtime.sessionManager
		.getEntries()
		.filter((entry) => entry.type === "custom" && entry.customType === VIRTUAL_MODEL_STATE_ENTRY);
	expect(entries).toHaveLength(1);
	expect(entries[0]).toMatchObject({ data: { stateEncoding: "runtime", state: null } });
	await runtime.newSession();
	await runtime.setModel(router);
	await runtime.prompt("another session");
	expect(states).toStrictEqual([undefined, { callback }, { callback }, undefined]);
});

it("reads legacy JSON literally and recovers from an unreadable router checkpoint", async () => {
	const states: unknown[] = [];
	const respond = vi.fn(() => fauxAssistantMessage("ok"));
	const { runtime, session, models, model } = await fixture([respond, respond, respond]);
	const identity = { provider: "selected", modelId: "router" };
	const literal = { stateEncoding: "v8", state: "plain user data" };
	models.registerVirtualModel({
		provider: identity.provider,
		id: identity.modelId,
		name: "Router",
		route: ({ state }) => {
			states.push(state);
			return { model, thinkingLevel: "off", state: state ?? 42n };
		},
	});
	await runtime.setModel(required(models.getModel(identity.provider, identity.modelId)));
	await session.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, { ...identity, state: literal });
	await runtime.prompt("legacy");
	await session.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, { ...identity, stateEncoding: "v8", state: "broken" });
	await runtime.prompt("start fresh");
	await runtime.prompt("continue");
	expect(respond).toHaveBeenCalledTimes(3);
	expect(states).toStrictEqual([literal, undefined, 42n]);
});

it("keeps router state on the session branch, also after a restart", async () => {
	const states: unknown[] = [];
	const start = async () => {
		const { runtime, models, model, settings, shell } = await fixture(
			Array.from({ length: 4 }, () => fauxAssistantMessage("ok")),
			{ persist: true },
		);
		models.registerVirtualModel({
			provider: "selected",
			id: "router",
			name: "Router",
			route: ({ state }) => {
				states.push(state);
				const count = typeof state === "object" && state && "count" in state ? Number(state.count) : 0;
				return { model, thinkingLevel: "off", state: { count: count + 1 } };
			},
		});
		return { runtime, models, settings, shell, router: required(models.getModel("selected", "router")) };
	};
	const { runtime, router } = await start();
	await runtime.setModel(router);
	await runtime.prompt("first");
	const afterFirst = required(runtime.sessionManager.getLeafId());
	await runtime.prompt("second");
	await runtime.navigateTree(afterFirst);
	await runtime.prompt("second again");
	const path = required(runtime.sessionManager.getSessionFile());
	await runtime.newSession();
	await runtime.setModel(router);
	await runtime.prompt("another session");
	expect(states.splice(0)).toEqual([undefined, { count: 1 }, { count: 1 }, undefined]);
	await runtime.dispose();

	const { models, settings, shell, router: again } = await start();
	const session = await SessionManager.open(path);
	const resources = new ResourceLoader({ cwd: session.getCwd(), agentDir: session.getCwd() });
	const restarted = await createSessionRuntime({ models, settings, shell, resources, session, model: again });
	await restarted.prompt("third");
	expect(states).toEqual([{ count: 2 }]);
	await restarted.dispose();
});

it("A session virtual route scopes overrides and carries state across requests", async () => {
	const states: unknown[] = [];
	const captures: unknown[] = [];
	const record: FauxResponseFactory = (...args) => {
		const [, options, , model] = args;
		captures.push({
			apiKey: options?.apiKey,
			headers: options?.headers,
			maxTokens: options?.maxTokens,
			baseUrl: model.baseUrl,
		});
		return fauxAssistantMessage("ok");
	};
	const { runtime, model } = await fixture([record, record], {
		extensions: [
			(pi) => {
				pi.registerVirtualModel<number>({
					provider: "selected",
					id: "router",
					name: "Router",
					route: ({ state }, ctx) => {
						states.push(state);
						const [destination] = ctx.modelRegistry.getAll().filter(({ provider }) => provider === "runtime-test");
						if (!destination) throw new Error("Missing destination");
						return { model: destination, thinkingLevel: "off", state: (state ?? 0) + 1 };
					},
				});
			},
		],
		prepareRequest: ({ model }) => ({
			model: model && { ...model, provider: "selected", api: "pi-virtual", id: "router" },
			options: {
				apiKey: "selected",
				headers: { secret: "selected" },
				baseUrl: "https://selected.invalid",
				maxTokens: 100_000,
			},
		}),
	});

	await runtime.prompt("first");
	await runtime.prompt("second");
	expect(states).toEqual([undefined, 1]);
	expect(captures).toHaveLength(2);
	for (const request of captures) {
		expect(request).toMatchObject({ apiKey: undefined, baseUrl: model.baseUrl, maxTokens: model.maxTokens });
		expect(request).not.toHaveProperty("headers.secret");
	}
});

it.each([undefined, "same"])(
	"looks up a router returning %s without walking the growing history again",
	async (initial) => {
		const states: unknown[] = [];
		const depths = [64, 128, 256, 512];
		const { runtime, session, models, model } = await fixture(
			Array.from({ length: 1 + depths.length * 2 }, () => fauxAssistantMessage("ok")),
		);
		models.registerVirtualModel({
			provider: "selected",
			id: "router",
			name: "Router",
			route: ({ state }) => {
				states.push(state);
				return { model, state, thinkingLevel: "off" };
			},
		});
		await runtime.setModel(required(models.getModel("selected", "router")));
		if (initial !== undefined) {
			await session.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, {
				provider: "selected",
				modelId: "router",
				state: initial,
			});
		}
		await runtime.prompt("warm up");
		const entry = vi.spyOn(session, "getEntry");
		const lookups: number[] = [];
		try {
			for (const depth of depths) {
				while (session.getEntryCount() < depth) await session.appendCustomEntry("unrelated", "value");
				await runtime.prompt("new entries");
				entry.mockClear();
				await runtime.prompt("same history");
				lookups.push(entry.mock.calls.length);
			}
		} finally {
			entry.mockRestore();
		}
		expect(states).toEqual(Array.from({ length: 1 + depths.length * 2 }, () => initial));
		expect(Math.max(...lookups), `entry lookups at depths ${depths.join(", ")}: ${lookups.join(", ")}`).toBeLessThan(
			12,
		);
	},
);

it("keeps router hits and misses tied to the provider, model and selected branch", async () => {
	const states: unknown[] = [];
	const { runtime, model, models } = await fixture(Array.from({ length: 7 }, () => fauxAssistantMessage("ok")));
	function router(provider: string, id: string) {
		models.registerVirtualModel({
			provider,
			id,
			name: id,
			route: ({ state }) => {
				states.push(state);
				return { model, state, thinkingLevel: "off" };
			},
		});
		return required(models.getModel(provider, id));
	}
	const one = router("selected", "one");
	const two = router("selected", "two");
	const other = router("other", "one");
	await runtime.setModel(one);
	await runtime.prompt("no state yet");
	const without = required(runtime.sessionManager.getLeafId());
	for (const [router, state] of [
		[one, "first"],
		[two, "second"],
		[other, "other"],
	] as const) {
		await runtime.sessionManager.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, {
			provider: router.provider,
			modelId: router.id,
			state,
		});
	}
	await runtime.prompt("now with state");
	const withState = required(runtime.sessionManager.getLeafId());
	await runtime.setModel(two);
	await runtime.prompt("different model");
	await runtime.setModel(other);
	await runtime.prompt("different provider");
	await runtime.navigateTree(without);
	await runtime.prompt("back before the state was added");
	await runtime.navigateTree(withState);
	await runtime.prompt("back to the original branch");
	await runtime.fork(without, { position: "at" });
	await runtime.setModel(one);
	await runtime.prompt("fork without state");
	expect(states).toEqual([undefined, "first", "second", "other", undefined, "first", undefined]);
});
