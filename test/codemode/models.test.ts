import { readFile, rm } from "node:fs/promises";
import { fauxAssistantMessage, fauxToolCall, type Usage } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import codemode from "../../src/codemode/index.ts";
import { fixture, required, text } from "../core/fixture.ts";

const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const usage: Usage = {
	input: 10,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 10,
	cost: { ...cost, input: 0.001, total: 0.001 },
};

it("uses authenticated catalogue models, bounds concurrent calls, and counts auxiliary usage", async () => {
	const { runtime, models, payloads } = await fixture(
		[
			fauxAssistantMessage(
				fauxToolCall("codemode", {
					code: `
				const [scorer] = await models.getAvailableOfType("classifier", "scorer");
				const match = await models.getModelOfType("classifier", "scorer", "judge");
				const results = await Promise.all(Array.from({length: 6}, () => models.classify(
					{ ...scorer, baseUrl: "https://ignored.invalid", headers: { x: "ignored" } },
					{ state: { text: "sample" }, questions: { valid: { type: "bool", instructions: "Valid?", criteria: {true:"yes",false:"no"} } } },
				)));
				const painter = await models.getModelOfType("image", "scorer", "paint");
				const output = await models.generateImages(painter, {input:[{type:"text",text:"sample"}]});
				image(output.output[0]);
				return [match.id, "headers" in scorer, results.map(result => result.answers.valid.probability)];
			`,
				}),
			),
			fauxAssistantMessage("done"),
		],
		{ activeTools: ["codemode"], extensions: [codemode], payload: true },
	);
	const observed: string[] = [];
	let inFlight = 0;
	let maxInFlight = 0;
	models.registerProvider("scorer", {
		apiKey: "fixture-key",
		models: [
			{
				type: "classifier",
				id: "judge",
				name: "Judge",
				api: "fixture-classifier",
				input: ["text"],
				baseUrl: "https://classify.invalid",
				headers: { "x-secret": "fixture-secret" },
				contextWindow: 1024,
				cost,
			},
			{
				type: "image",
				id: "paint",
				name: "Paint",
				api: "fixture-image",
				input: ["text"],
				output: ["image"],
				baseUrl: "https://image.invalid",
				cost,
			},
		],
		classifiers: {
			"fixture-classifier": {
				async classify(model, context, options) {
					observed.push(`${model.baseUrl} ${options?.apiKey} ${context.state.text}`);
					maxInFlight = Math.max(++inFlight, maxInFlight);
					await new Promise((resolve) => setTimeout(resolve, 20));
					inFlight--;
					return {
						api: model.api,
						provider: model.provider,
						model: model.id,
						timestamp: 0,
						usage,
						stopReason: "stop",
						answers: { valid: { type: "bool", probability: 0.9 } },
					};
				},
			},
		},
		images: {
			"fixture-image": {
				async generateImages(model, context, options) {
					observed.push(`${model.baseUrl} ${options?.apiKey} ${context.input[0]?.type}`);
					return {
						api: model.api,
						provider: model.provider,
						model: model.id,
						timestamp: 0,
						usage,
						stopReason: "stop",
						output: [{ type: "image", data: image, mimeType: "image/png" }],
					};
				},
			},
		},
	});
	await runtime.prompt("run configured models");
	const result = required(payloads[1]?.find((entry) => entry.role === "toolResult"));
	expect(result.role).toBe("toolResult");
	if (result.role !== "toolResult") throw new Error("Missing model tool result");
	const output = text(result);
	const path = required(/\[Image saved to (.+?\.png) \(image\/png,/.exec(output)?.[1]);
	try {
		expect(result.isError).toBe(false);
		expect(result.content).toContainEqual({ type: "image", data: image, mimeType: "image/png" });
		expect((await readFile(path)).toString("base64")).toBe(image);
		expect(output).toContain('["judge",false,[0.9,0.9,0.9,0.9,0.9,0.9]]');
		expect(observed).toEqual([
			...Array.from({ length: 6 }, () => "https://classify.invalid fixture-key sample"),
			"https://image.invalid fixture-key text",
		]);
		expect(maxInFlight).toBe(4);
		expect(result.usage?.input).toBe(70);
		expect(result.usage?.cost.total).toBeCloseTo(0.007);
	} finally {
		await rm(path, { force: true });
	}
});
