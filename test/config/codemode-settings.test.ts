import { expect, it } from "vitest";
import { SettingsManager } from "../../src/config/index.ts";
import { validateSettings } from "../../src/config/settings-validation.ts";

it("defaults code mode to on and accepts a zero inline budget", () => {
	expect(SettingsManager.inMemory().getCodemodeSettings()).toEqual({ mode: "on", inlineBudget: 3000 });
	const codemode = { mode: "only", inlineBudget: 0 } as const;
	expect(() => validateSettings({ codemode })).not.toThrow();
	expect(SettingsManager.inMemory({ codemode }).getCodemodeSettings()).toEqual(codemode);
});

it.each([{ mode: "off" }, { inlineBudget: -1 }, { inlineBudget: 0.5 }, { inlineBudget: Infinity }])(
	"rejects invalid code mode settings %j",
	(codemode) => {
		expect(() => validateSettings({ codemode })).toThrow("Invalid codemode setting");
	},
);
