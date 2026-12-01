import { fauxProvider } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { parseArgs } from "../../src/cli/args.ts";
import { selectModel } from "../../src/cli/model.ts";
import { SettingsManager } from "../../src/config/index.ts";
import { ModelRuntime } from "../../src/models/index.ts";
import { SessionManager } from "../../src/session/index.ts";

it("leaves the startup thinking option unset when there is no model", async () => {
	const models = await ModelRuntime.create({ providerFactories: {} });
	const session = SessionManager.inMemory(process.cwd());
	try {
		const selection = await selectModel(
			parseArgs(["--thinking", "high"]),
			models,
			SettingsManager.inMemory(),
			session,
			"interactive",
			new AbortController().signal,
			(message) => {
				throw new Error(message);
			},
		);
		expect(selection).toEqual({ model: undefined, thinkingLevel: undefined, scopedModels: [] });
	} finally {
		await session.close();
		await models.close();
	}
});

it("carries reasoning to an explicitly selected startup model when the model catalog is skipped", async () => {
	const faux = fauxProvider({
		provider: "cli-thinking",
		models: [
			{ id: "start", reasoning: true },
			{ id: "target", reasoning: true },
		],
	});
	const models = await ModelRuntime.create({ providerFactories: { [faux.provider.id]: () => faux.provider } });
	const session = SessionManager.inMemory(process.cwd());
	try {
		await session.appendModelChange(faux.provider.id, "start");
		await session.appendThinkingLevelChange("high");
		const selection = await selectModel(
			parseArgs(["--provider", faux.provider.id, "--model", "target"]),
			models,
			SettingsManager.inMemory({ defaultThinkingLevel: "low" }),
			session,
			"interactive",
			new AbortController().signal,
			(message) => {
				throw new Error(message);
			},
		);
		expect(selection).toMatchObject({ model: { id: "target" }, thinkingLevel: "high" });
	} finally {
		await session.close();
		await models.close();
	}
});

it("starts a new session with the saved default model", async () => {
	const faux = fauxProvider({ provider: "cli-default", models: [{ id: "first" }, { id: "last-used" }] });
	const models = await ModelRuntime.create({ providerFactories: { [faux.provider.id]: () => faux.provider } });
	const session = SessionManager.inMemory(process.cwd());
	try {
		const selection = await selectModel(
			parseArgs([]),
			models,
			SettingsManager.inMemory({ defaultProvider: faux.provider.id, defaultModel: "last-used" }),
			session,
			"interactive",
			new AbortController().signal,
			(message) => {
				throw new Error(message);
			},
		);
		expect(selection.model).toMatchObject({ provider: faux.provider.id, id: "last-used" });
	} finally {
		await session.close();
		await models.close();
	}
});
