import { expect, it } from "vitest";
import type { RpcExtensionUIRequest } from "../../../src/modes/rpc/protocol.ts";
import { createRpcUI } from "../../../src/modes/rpc/ui.ts";

it("correlates replies by UUID while supporting each dialog's wire fields", async () => {
	const requests: RpcExtensionUIRequest[] = [];
	const { ui, reply } = createRpcUI((request) => requests.push(request));
	const answer = Promise.all([
		ui.select("Choose", ["first", "second"], { timeout: 1_000 }),
		ui.confirm("Confirm", "Continue?"),
		ui.input("Input", "example"),
		ui.editor("Edit", "old"),
	]);
	if (requests.length !== 4) throw new Error("Missing dialog requests");
	expect(requests).toEqual([
		{
			type: "extension_ui_request",
			id: expect.any(String),
			method: "select",
			title: "Choose",
			options: ["first", "second"],
			timeout: 1_000,
		},
		{
			type: "extension_ui_request",
			id: expect.any(String),
			method: "confirm",
			title: "Confirm",
			message: "Continue?",
			timeout: undefined,
		},
		{
			type: "extension_ui_request",
			id: expect.any(String),
			method: "input",
			title: "Input",
			placeholder: "example",
			timeout: undefined,
		},
		{ type: "extension_ui_request", id: expect.any(String), method: "editor", title: "Edit", prefill: "old" },
	]);
	expect(new Set(requests.map(({ id }) => id)).size).toBe(4);
	for (const request of requests.reverse()) {
		const envelope = { type: "extension_ui_response" as const, id: request.id };
		if (request.method === "confirm") reply({ ...envelope, confirmed: true });
		else if (request.method === "input") reply({ ...envelope, cancelled: true });
		else if (request.method === "select") reply({ ...envelope, value: "second" });
		else reply({ ...envelope, value: "updated" });
	}
	expect(await answer).toEqual(["second", true, undefined, "updated"]);
});

it("applies local abort signals before sending and while awaiting a reply", async () => {
	const requests: RpcExtensionUIRequest[] = [];
	const { ui, close } = createRpcUI((request) => requests.push(request));
	const abort = new AbortController();
	const input = ui.input("Prompt", undefined, { signal: abort.signal });
	abort.abort();
	expect(await input).toBeUndefined();
	expect(await ui.confirm("Already aborted", "Prompt", { signal: abort.signal })).toBe(false);
	expect(requests).toHaveLength(1);
	const editor = ui.editor("Editor");
	close();
	expect(await editor).toBeUndefined();
	expect(await ui.editor("Closed")).toBeUndefined();
	expect(requests).toHaveLength(2);
});

it("sends detached notifications and uses headless UI defaults", async () => {
	const requests: RpcExtensionUIRequest[] = [];
	const { ui } = createRpcUI((request) => requests.push(request));
	ui.notify("notice", "warning");
	ui.setStatus("status", "running");
	ui.setStatus("status", undefined);
	ui.setWidget("widget", ["first"], { placement: "belowEditor" });
	ui.setWidget("widget", undefined);
	ui.setTitle("title");
	ui.setEditorText("text");
	ui.pasteToEditor("paste");
	const unavailable = () => {
		throw new Error("Unexpected component creation");
	};
	ui.setWidget("ignored", unavailable);
	ui.setEditorComponent(unavailable);
	ui.setFooter(unavailable);
	ui.setHeader(unavailable);
	ui.onTerminalInput(unavailable)();
	ui.setToolsExpanded(true);
	expect(await ui.custom(unavailable)).toBeUndefined();
	expect(ui.getEditorComponent()).toBeUndefined();
	expect(ui.getEditorText()).toBe("");
	expect(ui.getToolsExpanded()).toBe(false);
	expect(ui.getAllThemes()).toEqual([]);
	expect(ui.getTheme("dark")).toBeUndefined();
	expect(ui.setTheme("dark")).toEqual({ success: false, error: "Theme switching not supported in RPC mode" });
	expect(requests.map((record) => JSON.parse(JSON.stringify(record)))).toEqual([
		expect.objectContaining({ method: "notify", message: "notice", notifyType: "warning" }),
		expect.objectContaining({ method: "setStatus", statusKey: "status", statusText: "running" }),
		{ type: "extension_ui_request", id: expect.any(String), method: "setStatus", statusKey: "status" },
		expect.objectContaining({
			method: "setWidget",
			widgetKey: "widget",
			widgetLines: ["first"],
			widgetPlacement: "belowEditor",
		}),
		{ type: "extension_ui_request", id: expect.any(String), method: "setWidget", widgetKey: "widget" },
		expect.objectContaining({ method: "setTitle", title: "title" }),
		expect.objectContaining({ method: "set_editor_text", text: "text" }),
		expect.objectContaining({ method: "set_editor_text", text: "paste" }),
	]);
});

it("ignores wrong-kind replies without consuming either pending dialog", async () => {
	const requests: RpcExtensionUIRequest[] = [];
	const { ui, reply } = createRpcUI((request) => requests.push(request));
	const confirmation = ui.confirm("Confirm", "Continue?");
	const text = ui.input("Input");
	const [check, input] = requests;
	if (!check || !input) throw new Error("Missing dialogs");
	reply({ type: "extension_ui_response", id: check.id, value: "ignored" });
	reply({ type: "extension_ui_response", id: input.id, confirmed: false });
	reply({ type: "extension_ui_response", id: check.id, confirmed: true });
	reply({ type: "extension_ui_response", id: input.id, value: "answer" });
	expect(await Promise.all([confirmation, text])).toEqual([true, "answer"]);
});
