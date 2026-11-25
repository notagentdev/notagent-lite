import { type EditorComponent, getNativeClipboard } from "@better-pi/tui";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { SessionRuntime } from "../../core/index.ts";
import { CustomEditor, type ExternalEditResult } from "../../ui/index.ts";
import type { AppKeybinding } from "../../ui/types.ts";
import { imageAttachment, resolveAttachments } from "./attachments.ts";
import type { Notices } from "./notices.ts";

interface InputHost {
	runtime: SessionRuntime;
	editor(): EditorComponent;
	command(text: string): Promise<void> | undefined;
	shell(text: string): Promise<void>;
	edit(text: string): Promise<ExternalEditResult>;
	quit(): void;
	suspend(): Promise<void>;
	changed(): void;
	notices: Notices;
	toggleExpanded(): void;
	toggleThinking(): void;
	signal: AbortSignal;
	pasteImage?(): Promise<ImageContent | undefined>;
}

export function createInput(host: InputHost) {
	const { runtime } = host;
	const history: string[] = [];
	let attachments: ImageContent[] = [];
	let escapeAt = Number.NEGATIVE_INFINITY;
	let clearAt = Number.NEGATIVE_INFINITY;
	let preparation = Promise.resolve();

	const launch = (work: () => unknown) => {
		void Promise.resolve()
			.then(work)
			.catch((error: unknown) => {
				if (!host.signal.aborted) host.notices.error(error);
			})
			.finally(host.changed);
	};
	const restore = (messages: string[]) => {
		if (!messages.length) return;
		const editor = host.editor();
		const draft = editor.getExpandedText?.() ?? editor.getText();
		editor.setText([...messages, draft].filter(Boolean).join("\n\n"));
	};
	const dequeue = () => {
		const { steering, followUp } = runtime.clearQueue();
		restore([...steering, ...followUp]);
	};
	const submit = (raw: string, mode: "steer" | "followUp") => {
		const text = raw.trim();
		if (!text && !attachments.length) return;
		const editor = host.editor();
		editor.setText("");
		if (text && history.at(-1) !== text) {
			history.push(text);
			if (history.length > 100) history.shift();
			editor.addToHistory?.(text);
		}
		const images = attachments;
		attachments = [];
		const session = runtime.extensionRunner;
		const start = async () => {
			host.signal.throwIfAborted();
			if (session !== runtime.extensionRunner) return;
			const command = host.command(text);
			if (command) {
				attachments = [...images, ...attachments];
				launch(() => command);
				return;
			}
			if (text.startsWith("!")) {
				attachments = [...images, ...attachments];
				launch(() => host.shell(text));
				return;
			}
			try {
				const resolved = /(?:^|\s)@\S/.test(text)
					? await resolveAttachments(text, runtime.sessionManager.getCwd(), host.signal)
					: { text, images: [] };
				host.signal.throwIfAborted();
				if (session !== runtime.extensionRunner) return;
				void runtime
					.prompt(resolved.text, { streamingBehavior: mode, images: [...images, ...resolved.images] })
					.catch((error: unknown) => {
						if (!host.signal.aborted) host.notices.error(error);
					})
					.finally(host.changed);
			} catch (error) {
				restore([text]);
				attachments = [...images, ...attachments];
				throw error;
			}
		};
		preparation = preparation
			.then(start)
			.catch((error: unknown) => {
				if (!host.signal.aborted) host.notices.error(error);
			})
			.finally(host.changed);
	};

	const paste = async () => {
		const clipboard = getNativeClipboard();
		const paths = await clipboard?.getFilePaths?.();
		if (paths?.length) {
			pasteText(`${paths.map((path) => (/\s/.test(path) ? `@"${path}"` : `@${path}`)).join(" ")} `);
			return;
		}
		const rawImage = host.pasteImage ? undefined : await clipboard?.getImage();
		const image = host.pasteImage ? await host.pasteImage() : rawImage ? imageAttachment(rawImage) : undefined;
		if (image) {
			if (attachments.length === 16) throw new Error("At most 16 clipboard images can be attached per message");
			attachments.push(image);
			host.notices.show(`Image attached (${attachments.length} pending).`);
			return;
		}
		if (rawImage) throw new Error("Unsupported clipboard image");
		const text = await clipboard?.getText();
		if (text) pasteText(text);
	};
	const pasteText = (text: string) => host.editor().handleInput(`\x1b[200~${text}\x1b[201~`);
	const command = (name: string) => launch(() => host.command(`/${name}`));
	const interrupt = () => {
		if (!runtime.isIdle || runtime.isBashRunning) {
			escapeAt = Number.NEGATIVE_INFINITY;
			dequeue();
			launch(() => runtime.abort());
			return;
		}
		const editor = host.editor();
		const draft = editor.getText().trimStart();
		if (draft.startsWith("!")) {
			editor.setText("");
			host.changed();
			return;
		}
		if (draft) return;
		const now = Date.now();
		const action = runtime.settingsManager.getDoubleEscapeAction();
		if (now - escapeAt < 500 && action !== "none") {
			escapeAt = Number.NEGATIVE_INFINITY;
			command(action);
		} else escapeAt = now;
	};
	const actions: Partial<Record<AppKeybinding, () => void>> = {
		"app.interrupt": interrupt,
		"app.clear": () => {
			const editor = host.editor();
			const now = Date.now();
			if (now - clearAt < 500) host.quit();
			else {
				editor.setText("");
				attachments = [];
				clearAt = now;
			}
			host.changed();
		},
		"app.exit": host.quit,
		"app.suspend": () => launch(host.suspend),
		"app.editor.external": () =>
			launch(async () => {
				const editor = host.editor();
				const result = await host.edit(editor.getExpandedText?.() ?? editor.getText());
				if ("text" in result && result.text !== undefined && editor === host.editor()) editor.setText(result.text);
			}),
		"app.tools.expand": host.toggleExpanded,
		"app.thinking.toggle": host.toggleThinking,
		"app.thinking.cycle": () => launch(() => runtime.cycleThinkingLevel()),
		"app.model.select": () => command("model"),
		"app.model.cycleForward": () => launch(() => runtime.cycleModel("forward")),
		"app.model.cycleBackward": () => launch(() => runtime.cycleModel("backward")),
		"app.session.new": () => command("new"),
		"app.session.fork": () => command("fork"),
		"app.session.tree": () => command("tree"),
		"app.session.resume": () => command("resume"),
		"app.message.copy": () => command("copy"),
		"app.message.followUp": () => {
			const editor = host.editor();
			submit(editor.getExpandedText?.() ?? editor.getText(), "followUp");
		},
		"app.message.dequeue": () => {
			dequeue();
			host.changed();
		},
	};
	return {
		bind(editor: EditorComponent) {
			editor.onSubmit = (text) => submit(text, "steer");
			editor.onChange = host.changed;
			for (const line of history) editor.addToHistory?.(line);
			if (editor instanceof CustomEditor) {
				for (const [action, handler] of Object.entries(actions)) {
					if (isAction(action) && handler) editor.onAction(action, handler);
				}
				editor.onPasteImage = () => launch(paste);
			}
		},
		submit,
		suspend: actions["app.suspend"],
	};
}

function isAction(action: string): action is AppKeybinding {
	return action.startsWith("app.");
}
