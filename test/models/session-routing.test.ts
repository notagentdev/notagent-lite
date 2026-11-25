import { type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { fixture } from "../core/fixture.ts";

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
