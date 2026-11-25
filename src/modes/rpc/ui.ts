import { randomUUID } from "node:crypto";
import { createBuiltinTheme } from "../../config/index.ts";
import { createNoopUI, type ExtensionUIContext, type ExtensionUIDialogOptions } from "../../extensions/index.ts";
import type { RpcExtensionUIRequest, RpcExtensionUIResponse } from "./protocol.ts";

type RequestBody<T = RpcExtensionUIRequest> = T extends RpcExtensionUIRequest ? Omit<T, "id" | "type"> : never;
type Dialog = Extract<RequestBody, { method: "select" | "confirm" | "input" | "editor" }>;

const maxPendingDialogs = 32;
const maxTimerDelay = 2_147_483_647;

export function createRpcUI(send: (request: RpcExtensionUIRequest) => void) {
	const pending = new Map<string, { method: Dialog["method"]; finish: (response?: RpcExtensionUIResponse) => void }>();
	let closed = false;

	function sendRequest(request: RequestBody, id = randomUUID()): void {
		send({ type: "extension_ui_request", id, ...request });
	}

	function ask(request: Dialog, options?: ExtensionUIDialogOptions): Promise<RpcExtensionUIResponse | undefined> {
		if (closed || options?.signal?.aborted) return Promise.resolve(undefined);
		if (pending.size >= maxPendingDialogs) return Promise.reject(new Error("Too many pending RPC dialogs"));
		const id = randomUUID();
		const { signal, timeout } = options ?? {};
		return new Promise((resolve, reject) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const cancel = () => finish();
			function finish(response?: RpcExtensionUIResponse) {
				pending.delete(id);
				signal?.removeEventListener("abort", cancel);
				clearTimeout(timer);
				resolve(response);
			}
			pending.set(id, { method: request.method, finish });
			signal?.addEventListener("abort", cancel, { once: true });
			if (timeout !== undefined && Number.isFinite(timeout) && timeout > 0) {
				timer = setTimeout(cancel, Math.min(timeout, maxTimerDelay));
			}
			try {
				sendRequest(request, id);
			} catch (error) {
				reject(error);
				finish();
			}
		});
	}

	async function text(request: Exclude<Dialog, { method: "confirm" }>, options?: ExtensionUIDialogOptions) {
		const reply = await ask(request, options);
		return reply && "value" in reply ? reply.value : undefined;
	}

	function cancelAll(): void {
		for (const { finish } of pending.values()) finish();
	}

	const theme = createBuiltinTheme("dark", "truecolor");
	const setEditorText = (value: string) => sendRequest({ method: "set_editor_text", text: value });
	const ui: ExtensionUIContext = {
		...createNoopUI(() => theme),
		select: (title, options, opts) => text({ method: "select", title, options, timeout: opts?.timeout }, opts),
		confirm: async (title, message, opts) => {
			const reply = await ask({ method: "confirm", title, message, timeout: opts?.timeout }, opts);
			return reply && "confirmed" in reply ? reply.confirmed : false;
		},
		input: (title, placeholder, opts) => text({ method: "input", title, placeholder, timeout: opts?.timeout }, opts),
		editor: (title, prefill) => text({ method: "editor", title, prefill }),
		notify: (message, notifyType) => sendRequest({ method: "notify", message, notifyType }),
		setStatus: (statusKey, statusText) => sendRequest({ method: "setStatus", statusKey, statusText }),
		setWidget: (widgetKey, widgetLines, options) => {
			if (typeof widgetLines !== "function") {
				sendRequest({ method: "setWidget", widgetKey, widgetLines, widgetPlacement: options?.placement });
			}
		},
		setTitle: (title) => sendRequest({ method: "setTitle", title }),
		pasteToEditor: setEditorText,
		setEditorText,
		setTheme: () => ({ success: false, error: "Theme switching not supported in RPC mode" }),
	};
	return {
		ui,
		reply(response: RpcExtensionUIResponse) {
			const dialog = pending.get(response.id);
			if (
				dialog &&
				("cancelled" in response || (dialog.method === "confirm" ? "confirmed" in response : "value" in response))
			) {
				dialog.finish(response);
			}
		},
		cancelAll,
		close() {
			closed = true;
			cancelAll();
		},
	};
}
