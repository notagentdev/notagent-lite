import {
	type AutocompleteProvider,
	type EditorComponent,
	type OverlayHandle,
	type OverlayOptions,
	Text,
	type TUI,
} from "@notagent-lite/tui";
import type {
	AutocompleteProviderFactory,
	EditorFactory,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
	WorkingIndicatorOptions,
} from "../../extensions/index.ts";
import type { ReadonlyFooterDataProvider, ThemeContract as Theme } from "../../ui/index.ts";
import {
	type AppKeybindingsManager,
	type Theme as ChatTheme,
	createConfirmDialog,
	type DialogContext,
	EditorDialog,
	type ExternalEditResult,
	type FrameClock,
	InputDialog,
	SelectDialog,
	sanitizeText,
} from "../../ui/index.ts";
import type { Blocked, Dialogs, DisposableComponent } from "./dialogs.ts";

interface ExtensionView {
	current(): void;
	tui: TUI;
	dialogs: Dialogs;
	clock: FrameClock;
	keys: AppKeybindingsManager;
	theme(): ChatTheme;
	themes(): ReturnType<ExtensionUIContext["getAllThemes"]>;
	getTheme: ExtensionUIContext["getTheme"];
	setTheme: ExtensionUIContext["setTheme"];
	editor(): EditorComponent;
	makeEditor(factory: EditorFactory | undefined): void;
	autocomplete(): AutocompleteProvider;
	hiddenThinkingLabel(label: string | undefined): void;
	working(message: string | undefined, visible: boolean, indicator: WorkingIndicatorOptions | undefined): void;
	getToolsExpanded: ExtensionUIContext["getToolsExpanded"];
	setToolsExpanded: ExtensionUIContext["setToolsExpanded"];
	notify: ExtensionUIContext["notify"];
	setTitle(title: string): void;
	replaceHeader(component?: DisposableComponent): void;
	replaceFooter(component?: DisposableComponent): void;
	widgets(above: DisposableComponent[], below: DisposableComponent[]): void;
	footerData: ReadonlyFooterDataProvider;
	openExternalEditor(text: string): Promise<ExternalEditResult>;
	changed(): void;
}

export function createExtensionUI(view: ExtensionView) {
	const statuses = new Map<string, string>();
	const widgets = new Map<string, { component: DisposableComponent; below: boolean }>();
	const disposers = new Set<() => void>();
	let footerSubscriptions = new Set<() => void>();
	const providers: AutocompleteProviderFactory[] = [];
	let editorFactory: EditorFactory | undefined;
	let workingMessage: string | undefined;
	let workingVisible = true;
	let workingIndicator: WorkingIndicatorOptions | undefined;
	const context = (): DialogContext => ({ theme: view.theme(), keybindings: view.keys });
	const dialogOptions = (title: string, kind: Blocked["kind"], opts?: ExtensionUIDialogOptions) => ({
		signal: opts?.signal,
		timeout: opts?.timeout === undefined ? undefined : { clock: view.clock, ms: opts.timeout },
		blocked: { kind: opts?.blockedKind ?? kind, message: title.split("\n")[0] ?? "" },
	});
	const working = () => view.working(workingMessage, workingVisible, workingIndicator);
	const autocomplete = () =>
		view
			.editor()
			.setAutocompleteProvider?.(providers.reduce((current, factory) => factory(current), view.autocomplete()));
	const updateWidgets = () => {
		const all = [...widgets.values()];
		view.widgets(
			all.filter(({ below }) => !below).map(({ component }) => component),
			all.filter(({ below }) => below).map(({ component }) => component),
		);
	};
	const current = view.current;
	const ui: ExtensionUIContext = {
		select(title, options, opts) {
			current();
			const config = dialogOptions(title, "question", opts);
			return view.dialogs.open<string | undefined>(
				(onDone) =>
					new SelectDialog(context(), {
						title,
						options,
						...config,
						onDone,
						onToggleToolsExpanded: () => view.setToolsExpanded(!view.getToolsExpanded()),
					}),
				() => undefined,
				config,
			);
		},
		confirm(title, message, opts) {
			current();
			const config = dialogOptions(title, "permission", opts);
			return view.dialogs.open<boolean>(
				(onDone) => createConfirmDialog(context(), { title, message, ...config, onDone }),
				() => false,
				config,
			);
		},
		input(title, placeholder, opts) {
			current();
			const config = dialogOptions(title, "question", opts);
			return view.dialogs.open<string | undefined>(
				(onDone) => new InputDialog(context(), { title, placeholder, ...config, onDone }),
				() => undefined,
				config,
			);
		},
		editor(title, prefill) {
			current();
			return view.dialogs.open<string | undefined>(
				(onDone) =>
					new EditorDialog(view.tui, context(), {
						title,
						prefill,
						onDone,
						openExternalEditor: view.openExternalEditor,
					}),
				() => undefined,
				{ blocked: { kind: "question", message: title } },
			);
		},
		notify(message, type) {
			current();
			view.notify(message, type);
		},
		onTerminalInput(handler) {
			current();
			const remove = view.tui.addInputListener(handler);
			const dispose = () => {
				remove();
				disposers.delete(dispose);
			};
			disposers.add(dispose);
			return dispose;
		},
		setStatus(key, value) {
			current();
			if (value === undefined) statuses.delete(key);
			else statuses.set(key, sanitizeText(value));
			view.changed();
		},
		setWidget(
			key: string,
			content: string[] | ((tui: TUI, theme: Theme) => DisposableComponent) | undefined,
			options?: ExtensionWidgetOptions,
		) {
			current();
			const previous = widgets.get(key);
			const component =
				typeof content === "function"
					? content(view.tui, view.theme())
					: content
						? new Text(content.join("\n"))
						: undefined;
			if (component) widgets.set(key, { component, below: options?.placement === "belowEditor" });
			else widgets.delete(key);
			if (previous?.component !== component) previous?.component.dispose?.();
			updateWidgets();
		},
		setFooter(factory) {
			current();
			const subscriptions = new Set<() => void>();
			try {
				const component = factory?.(view.tui, view.theme(), {
					...view.footerData,

					onBranchChange(callback) {
						const remove = view.footerData.onBranchChange(callback);
						const dispose = () => {
							remove();
							subscriptions.delete(dispose);
						};
						subscriptions.add(dispose);
						return dispose;
					},
				});
				const previous = footerSubscriptions;
				footerSubscriptions = subscriptions;
				for (const dispose of previous) dispose();
				view.replaceFooter(component);
			} catch (error) {
				for (const dispose of subscriptions) dispose();
				throw error;
			}
		},
		setHeader(factory) {
			current();
			view.replaceHeader(factory?.(view.tui, view.theme()));
		},
		setTitle(title) {
			current();
			view.setTitle(title);
		},
		custom<T>(
			factory: (
				tui: TUI,
				theme: Theme,
				keys: AppKeybindingsManager,
				done: (result: T) => void,
			) => DisposableComponent | Promise<DisposableComponent>,
			options?: {
				overlay?: boolean;
				overlayOptions?: OverlayOptions | (() => OverlayOptions);
				onHandle?: (handle: OverlayHandle) => void;
				blocked?: Blocked;
			},
		) {
			current();
			return view.dialogs.open<T>(
				(done) => factory(view.tui, view.theme(), view.keys, done),
				() => {
					throw new Error("Custom component was dismissed");
				},
				options,
			);
		},
		pasteToEditor(text) {
			current();
			view.editor().handleInput(`\x1b[200~${text}\x1b[201~`);
			view.changed();
		},
		setEditorText(text) {
			current();
			view.editor().setText(text);
			view.changed();
		},
		getEditorText() {
			current();
			const editor = view.editor();
			return editor.getExpandedText?.() ?? editor.getText();
		},
		addAutocompleteProvider(factory) {
			current();
			if (!view.editor().setAutocompleteProvider)
				throw new Error("The current editor does not support autocomplete providers");
			providers.push(factory);
			try {
				autocomplete();
			} catch (error) {
				providers.pop();
				throw error;
			}
		},
		setEditorComponent(factory) {
			current();
			const create =
				factory && providers.length > 0
					? (...args: Parameters<EditorFactory>) => {
							const editor = factory(...args);
							if (!editor.setAutocompleteProvider)
								throw new Error("The replacement editor does not support registered autocomplete providers");
							return editor;
						}
					: factory;
			view.makeEditor(create);
			editorFactory = factory;
			autocomplete();
		},
		getEditorComponent() {
			current();
			return editorFactory;
		},
		get theme() {
			current();
			return view.theme();
		},
		getAllThemes() {
			current();
			return view.themes();
		},
		getTheme(name) {
			current();
			return view.getTheme(name);
		},
		setTheme(theme) {
			current();
			return view.setTheme(theme);
		},
		getToolsExpanded() {
			current();
			return view.getToolsExpanded();
		},
		setToolsExpanded(expanded) {
			current();
			return view.setToolsExpanded(expanded);
		},
		setWorkingMessage(message) {
			current();
			workingMessage = message;
			working();
		},
		setWorkingVisible(visible) {
			current();
			workingVisible = visible;
			working();
		},
		setWorkingIndicator(indicator) {
			current();
			workingIndicator = indicator && { ...indicator, frames: indicator.frames?.slice() };
			working();
		},
		setHiddenThinkingLabel(label) {
			current();
			view.hiddenThinkingLabel(label);
		},
	};
	return {
		ui,
		statuses,
		autocomplete,
		reset() {
			for (const dispose of disposers) dispose();
			for (const { component } of widgets.values()) component.dispose?.();
			widgets.clear();
			statuses.clear();
			providers.length = 0;
			updateWidgets();
			ui.setFooter(undefined);
			view.replaceHeader();
			if (editorFactory) ui.setEditorComponent(undefined);
			workingMessage = undefined;
			workingVisible = true;
			workingIndicator = undefined;
			working();
			view.hiddenThinkingLabel(undefined);
		},
	};
}
