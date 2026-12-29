import type { ImageContent } from "@earendil-works/pi-ai";
import { type EditorComponent, getNativeClipboard } from "@notagent-lite/tui";
import { PromptNotSavedError, type QueuedInput } from "../../core/index.ts";
import type { AppKeybinding } from "../../ui/index.ts";
import { type AppKeybindingsManager, CustomEditor, type ExternalEditResult } from "../../ui/index.ts";
import { imageAttachment, resolveAttachments, snapshotPaths } from "./attachments.ts";
import { createPromptHistory, type PromptHistoryHost } from "./prompt-history.ts";

interface InputHost extends PromptHistoryHost {
	keys: AppKeybindingsManager;
	command(text: string): Promise<void> | undefined;
	nameSession(text: string): void;
	shell(text: string): Promise<void>;
	edit(text: string): Promise<ExternalEditResult>;
	quit(): void;
	suspend(): Promise<void>;
	toggleExpanded(): void;
	toggleThinking(): void;
	pasteImage?(): Promise<ImageContent | undefined>;
}

export function createInput(host: InputHost) {
	const { runtime } = host;
	const history = createPromptHistory(host);
	let attachments: ImageContent[] = [];
	let restoredPaths = new Set<string>();
	let escapeAt = Number.NEGATIVE_INFINITY;
	let clearAt = Number.NEGATIVE_INFINITY;
	let preparation = Promise.resolve();
	let generation = new AbortController();
	const current = (signal: AbortSignal) => !signal.aborted && !host.signal.aborted;
	const readDraft = () => host.editor().getExpandedText?.() ?? host.editor().getText();

	const launch = (work: () => unknown) => {
		void Promise.resolve()
			.then(work)
			.catch((error: unknown) => {
				if (!host.signal.aborted) host.notices.error(error);
			})
			.finally(host.changed);
	};
	const imageOptions = () => ({
		resize: runtime.settingsManager.getImageAutoResize(),
		options: runtime.model?.inputLimits?.images?.resize,
	});
	const attach = (images: ImageContent[]) => {
		if (!images.length) return;
		attachments = [...images, ...attachments];
		host.notices.show(`Image attached (${attachments.length} pending).`);
	};
	const restore = (messages: QueuedInput[], paths?: ReadonlySet<string>) => {
		if (!messages.length) return;
		const editor = host.editor();
		const draft = editor.getExpandedText?.() ?? editor.getText();
		for (const path of paths ?? messages.flatMap(({ text }) => [...snapshotPaths(text)])) restoredPaths.add(path);
		attach(messages.flatMap(({ images }) => images));
		editor.setText([...messages.map(({ text }) => text), draft].filter(Boolean).join("\n\n"));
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
		if (text) history.record(text, editor);
		const images = attachments;
		attachments = [];
		const paths = restoredPaths;
		restoredPaths = new Set();
		const signal = AbortSignal.any([generation.signal, host.signal]);
		const start = async () => {
			if (signal.aborted) return;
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
					? await resolveAttachments(text, runtime.sessionManager.getCwd(), imageOptions(), signal, paths)
					: { text, images: [] };
				if (signal.aborted) return;
				let accepted = false;
				void runtime
					.prompt(resolved.text, {
						streamingBehavior: mode,
						images: [...images, ...resolved.images],
						preflightResult: (disposition) => {
							accepted = true;
							if (disposition !== "handled" && !signal.aborted) host.nameSession(text);
						},
					})
					.catch((error: unknown) => {
						if (signal.aborted) return;
						const restoredDraft = !accepted || error instanceof PromptNotSavedError;
						if (restoredDraft) restore([{ text: raw, images }], paths);
						host.notices.error(error, { restoredDraft });
					})
					.finally(host.changed);
			} catch (error) {
				if (signal.aborted) return;
				restore([{ text: raw, images }], paths);
				host.notices.error(error, { restoredDraft: true });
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
		const signal = generation.signal;
		const clipboard = host.pasteImage ? undefined : getNativeClipboard();
		const paths = await clipboard?.getFilePaths?.();
		if (!current(signal)) return;
		if (paths?.length) {
			pasteText(`${paths.map((path) => (/\s/.test(path) ? `@"${path}"` : `@${path}`)).join(" ")} `);
			return;
		}
		const rawImage = host.pasteImage ? undefined : await clipboard?.getImage();
		const image = host.pasteImage
			? await host.pasteImage()
			: rawImage
				? await imageAttachment(rawImage, imageOptions(), signal)
				: undefined;
		if (!current(signal)) return;
		if (image) {
			if (attachments.length >= 16) throw new Error("At most 16 clipboard images can be attached per message");
			attachments.push(image);
			host.notices.show(`Image attached (${attachments.length} pending).`);
			return;
		}
		if (rawImage) throw new Error("Unsupported clipboard image");
		const text = await clipboard?.getText();
		if (text && current(signal)) pasteText(text);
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
				restoredPaths.clear();
				clearAt = now;
			}
			host.changed();
		},
		"app.exit": host.quit,
		"app.suspend": () => launch(host.suspend),
		"app.editor.external": () =>
			launch(async () => {
				const editor = host.editor();
				const signal = generation.signal;
				const result = await host.edit(editor.getExpandedText?.() ?? editor.getText());
				if ("text" in result && result.text !== undefined && editor === host.editor() && current(signal))
					editor.setText(result.text);
			}),
		"app.tools.expand": host.toggleExpanded,
		"app.thinking.toggle": host.toggleThinking,
		"app.thinking.cycle": () =>
			launch(() => {
				if (runtime.model && !runtime.supportsThinking()) {
					host.notices.show("This model does not support thinking.");
					return;
				}
				return runtime.cycleThinkingLevel();
			}),
		"app.model.select": () => command("model"),
		"app.model.cycleForward": () => launch(() => runtime.cycleModel("forward", { persist: true })),
		"app.model.cycleBackward": () => launch(() => runtime.cycleModel("backward", { persist: true })),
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
	const pasteImage = () => launch(paste);
	return {
		history,
		restoreAttachments(text = "", images: ImageContent[] = []) {
			restoredPaths = snapshotPaths(text);
			attach(images);
		},
		reset(preserveDraft: boolean) {
			generation.abort();
			generation = new AbortController();
			preparation = Promise.resolve();
			escapeAt = clearAt = Number.NEGATIVE_INFINITY;
			if (!preserveDraft) {
				attachments = [];
				restoredPaths.clear();
				host.editor().setText("");
			}
		},
		control(data: string): boolean {
			const keys = host.keys;
			if (keys.matches(data, "tui.editor.historyPrevious") || keys.matches(data, "tui.editor.historyNext"))
				return false;
			if (keys.matches(data, "app.clipboard.pasteImage")) {
				pasteImage();
				return true;
			}
			if (keys.matches(data, "app.tasks.detach") && runtime.detachForegroundShells()) return true;
			for (const [action, handler] of Object.entries(actions)) {
				if (!isAction(action) || !handler || !keys.matches(data, action)) continue;
				if (action === "app.exit" && (readDraft() || attachments.length)) return false;
				handler();
				return true;
			}
			return false;
		},
		bind(editor: EditorComponent) {
			editor.onSubmit = (text) => submit(text, "steer");
			editor.onChange = host.changed;
			history.populate(editor);
			if (editor instanceof CustomEditor) {
				for (const [action, handler] of Object.entries(actions)) {
					if (isAction(action) && handler) editor.onAction(action, handler);
				}
				editor.onPasteImage = pasteImage;
				editor.onTaskDetach = () => runtime.detachForegroundShells();
			}
		},
		submit,
		suspend: actions["app.suspend"],
	};
}

function isAction(action: string): action is AppKeybinding {
	return action.startsWith("app.");
}
