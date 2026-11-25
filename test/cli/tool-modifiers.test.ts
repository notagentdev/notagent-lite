import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it } from "vitest";
import type { ExtensionFactory } from "../../src/extensions/index.ts";
import { fixture } from "./fixture.ts";

const name = "deferred_fixture_lookup";
const lookup: ExtensionFactory = (pi) => {
	pi.registerTool({
		name,
		label: name,
		description: "Look up a deferred fixture value",
		exposure: "deferred",
		parameters: Type.Object({}),
		async execute() {
			return { content: [{ type: "text", text: "fixture" }], details: undefined };
		},
	});
};

it.each([
	{ selection: "+grep,-read", expected: true },
	{ selection: "grep", expected: false },
	{ selection: `+grep,-read,-${name}`, expected: false },
])(
	"restores a tool-search loadout on CLI resume only with the default-tool modifier form ($selection)",
	async ({ selection, expected }) => {
		let loaded: string[] = [];
		let restored: string[] = [];
		const f = await fixture([
			fauxAssistantMessage(fauxToolCall("tool_search", { query: name })),
			({ messages }) => {
				loaded = getCurrentTools(messages).map(({ name }) => name);
				return fauxAssistantMessage("loaded");
			},
			({ messages }) => {
				restored = getCurrentTools(messages).map(({ name }) => name);
				return fauxAssistantMessage("resumed");
			},
		]);
		const args = [...f.baseArgs, "--offline", "--session-dir", f.cwd, "--no-mcp", "--print"];
		const options = { extensionFactories: [lookup] };
		const start = f.run([...args, "--tools", "read,tool_search", "Find the lookup tool"], options);
		expect(await start.done, start.stderr.text()).toBe(0);
		expect(loaded).toContain(name);
		const resume = f.run([...args, "--continue", "--tools", selection, "Resume the search"], options);
		expect(await resume.done, resume.stderr.text()).toBe(0);
		expect(restored.includes(name)).toBe(expected);
		expect(restored).toContain("grep");
		expect(restored).not.toContain("read");
	},
);
