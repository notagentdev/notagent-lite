import { describe, expect, it } from "vitest";
import { parseRpcFrame, type RpcCommands } from "../../../src/modes/rpc/protocol.ts";

const images = [{ type: "image" as const, data: "dGVzdA==", mimeType: "image/png" }];
const examples: RpcCommands = {
	prompt: { type: "prompt", message: "hello", images, streamingBehavior: "followUp" },
	steer: { type: "steer", message: "turn", images },
	follow_up: { type: "follow_up", message: "next", images },
	abort: { type: "abort" },
	clear_queue: { type: "clear_queue" },
	new_session: { type: "new_session", parentSession: "parent.jsonl" },
	get_state: { type: "get_state" },
	set_model: { type: "set_model", provider: "test", modelId: "test-model" },
	cycle_model: { type: "cycle_model" },
	get_available_models: { type: "get_available_models" },
	set_thinking_level: { type: "set_thinking_level", level: "max" },
	cycle_thinking_level: { type: "cycle_thinking_level" },
	get_available_thinking_levels: { type: "get_available_thinking_levels" },
	set_steering_mode: { type: "set_steering_mode", mode: "all" },
	set_follow_up_mode: { type: "set_follow_up_mode", mode: "one-at-a-time" },
	compact: { type: "compact", customInstructions: "keep decisions" },
	set_auto_compaction: { type: "set_auto_compaction", enabled: true },
	set_auto_retry: { type: "set_auto_retry", enabled: false },
	abort_retry: { type: "abort_retry" },
	bash: { type: "bash", command: "echo text", excludeFromContext: false },
	abort_bash: { type: "abort_bash" },
	get_session_stats: { type: "get_session_stats" },
	export_html: { type: "export_html", outputPath: "report.html" },
	switch_session: { type: "switch_session", sessionPath: "chosen.jsonl" },
	fork: { type: "fork", entryId: "entry" },
	clone: { type: "clone" },
	get_fork_messages: { type: "get_fork_messages" },
	get_entries: { type: "get_entries", since: "entry" },
	get_tree: { type: "get_tree" },
	get_last_assistant_text: { type: "get_last_assistant_text" },
	set_session_name: { type: "set_session_name", name: "name" },
	get_messages: { type: "get_messages" },
	get_commands: { type: "get_commands" },
};

const parse = (value: unknown) => parseRpcFrame(JSON.stringify(value));

describe("command validation", () => {
	for (const [type, command] of Object.entries(examples)) {
		it(`accepts ${type} with or without an id and rejects each malformed field`, () => {
			const identified = { ...command, id: "request" };
			expect(parse(command)).toEqual(command);
			expect(parse(identified)).toEqual(identified);
			expect(parse({ ...command, id: 42 })).toMatchObject({ type: "response", command: type, success: false });
			expect(parse({ ...identified, extra: true })).toMatchObject({
				type: "response",
				command: type,
				id: "request",
				success: false,
			});
			for (const key of Object.keys(command)) {
				if (key === "type") continue;
				expect(parse({ ...identified, [key]: null })).toMatchObject({
					type: "response",
					command: type,
					id: "request",
					success: false,
				});
			}
		});
	}
});

it("requires command fields and rejects unsupported enum strings and malformed image elements", () => {
	const malformed = [
		{ type: "prompt" },
		{ type: "steer" },
		{ type: "follow_up" },
		{ type: "set_model", provider: "test" },
		{ type: "set_model", modelId: "test" },
		{ type: "set_thinking_level", level: "highest" },
		{ type: "set_steering_mode", mode: "batch" },
		{ type: "set_follow_up_mode", mode: "first" },
		{ type: "prompt", message: "", streamingBehavior: "follow_up" },
		{ type: "set_auto_retry" },
		{ type: "set_auto_compaction" },
		{ type: "bash" },
		{ type: "switch_session" },
		{ type: "fork" },
		{ type: "set_session_name" },
		...[
			null,
			[],
			{ type: "text" },
			{ ...images[0], mimeType: 0 },
			{ ...images[0], data: true },
			{ ...images[0], data: "?" },
			{ ...images[0], data: "A" },
			{ ...images[0], data: "AA=" },
			{ ...images[0], extra: true },
			{ type: "image", data: "dGVzdA==" },
		].map((image) => ({ type: "prompt", message: "picture", images: [image] })),
	];
	for (const command of malformed) expect(parse(command)).toMatchObject({ type: "response", success: false });
	expect(parse({ type: "prompt", message: "hello" })).toEqual({ type: "prompt", message: "hello" });
});

it("responds to malformed JSON, garbage envelopes, and unknown command types", () => {
	for (const input of ["{", "null", "[]", "true", "42", '"text"', "{}", '{"type":8}']) {
		expect(parseRpcFrame(input)).toMatchObject({ type: "response", command: "parse", success: false });
	}
	for (const type of ["future", "constructor", "__proto__", "toString"]) {
		expect(parse({ type, id: "" })).toMatchObject({ type: "response", command: type, id: "", success: false });
	}
});

it("accepts exactly one well-typed extension dialog reply variant", () => {
	const envelope = { type: "extension_ui_response", id: "dialog" };
	for (const payload of [{ value: "" }, { confirmed: false }, { cancelled: true }]) {
		expect(parse({ ...envelope, ...payload })).toEqual({ ...envelope, ...payload });
	}
	for (const payload of [
		{},
		{ cancelled: false },
		{ value: 1 },
		{ confirmed: "yes" },
		{ value: "x", confirmed: true },
	]) {
		expect(parse({ ...envelope, ...payload })).toMatchObject({ type: "response", success: false, id: "dialog" });
	}
	expect(parse({ type: envelope.type, value: "text" })).toMatchObject({ type: "response", success: false });
});
