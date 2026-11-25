import { describe, expect, it } from "vitest";
import {
	allToolNames,
	createAllToolDefinitions,
	createCodingTools,
	createReadOnlyToolDefinitions,
	getBuiltInToolNames,
	getDefaultToolNames,
} from "../../src/tools/index.ts";
import { filesystem } from "./fs/fixtures.ts";

describe("tool registry", () => {
	const root = filesystem();

	it("exposes pi's registry and selects exactly one shell for the active backend", () => {
		expect([...allToolNames]).toEqual(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);
		expect(Object.keys(createAllToolDefinitions(root()))).toEqual([...allToolNames]);
		expect(getDefaultToolNames({ dialect: "bash" })).toEqual(["read", "bash", "edit", "write"]);
		expect(getBuiltInToolNames({ dialect: "pwsh" })).toEqual([
			"read",
			"powershell",
			"edit",
			"write",
			"grep",
			"find",
			"ls",
		]);
		expect(getBuiltInToolNames({ dialect: "powershell" })).toEqual(getBuiltInToolNames({ dialect: "pwsh" }));
		expect(createCodingTools(root()).map(({ name }) => name)).toEqual(getDefaultToolNames());
		expect(createReadOnlyToolDefinitions(root()).map(({ name }) => name)).toEqual(["read", "grep", "find", "ls"]);
	});
});
