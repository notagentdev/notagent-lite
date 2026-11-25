import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { sanitizeLine } from "../text/sanitize.ts";
import type { DialogContext } from "./dialog-kit.ts";
import { ListSelector } from "./list-selector.ts";

const LEVEL_DESCRIPTIONS: Readonly<Record<ThinkingLevel, string>> = {
	off: "No reasoning",
	minimal: "Very brief reasoning (~1k tokens)",
	low: "Light reasoning (~2k tokens)",
	medium: "Moderate reasoning (~8k tokens)",
	high: "Deep reasoning (~16k tokens)",
	xhigh: "Extra-high reasoning (~32k tokens)",
	max: "Maximum reasoning",
};

export interface ThinkingSelectorOptions {
	/** The levels the current model supports, in order. */
	readonly levels: readonly ThinkingLevel[];
	readonly current: ThinkingLevel;
	readonly onSelect: (level: ThinkingLevel) => void;
	readonly onCancel: () => void;
}

/** The thinking-level selector: each supported level with its description, the current one marked. */
export function createThinkingSelector(
	ctx: DialogContext,
	options: ThinkingSelectorOptions,
): ListSelector<ThinkingLevel> {
	return new ListSelector(ctx, {
		title: "Thinking level",
		items: options.levels,
		label: (level) => level,
		detail: (level) => ctx.theme.fg("muted", LEVEL_DESCRIPTIONS[level]),
		isCurrent: (level) => level === options.current,
		initial: (level) => level === options.current,
		onSelect: options.onSelect,
		onCancel: options.onCancel,
	});
}

export interface ThemeSelectorOptions {
	readonly themes: readonly string[];
	readonly current: string;
	/** Applies a theme for preview while the cursor rests on it; called with the current theme again on cancel. */
	readonly onPreview: (theme: string) => void;
	readonly onSelect: (theme: string) => void;
	readonly onCancel: () => void;
}

/** The theme selector: moving the cursor previews a theme, cancelling restores the current one. */
export function createThemeSelector(ctx: DialogContext, options: ThemeSelectorOptions): ListSelector<string> {
	return new ListSelector(ctx, {
		title: "Theme",
		items: options.themes,
		label: (theme) => theme,
		detail: (theme) => (theme === options.current ? ctx.theme.fg("muted", "(current)") : undefined),
		isCurrent: (theme) => theme === options.current,
		initial: (theme) => theme === options.current,
		onHighlight: options.onPreview,
		onSelect: options.onSelect,
		onCancel: () => {
			options.onPreview(options.current);
			options.onCancel();
		},
	});
}

/** A provider that offers a login, with its credential state. */
export interface LoginProvider {
	readonly id: string;
	readonly name: string;
	readonly state: "configured" | "not-configured" | "environment" | "unresolved";
}

export interface LoginSelectorOptions {
	readonly providers: readonly LoginProvider[];
	readonly onSelect: (provider: LoginProvider) => void;
	readonly onCancel: () => void;
}

/** The login selector: providers offering a login, searchable, each with its credential state. */
export function createLoginSelector(ctx: DialogContext, options: LoginSelectorOptions): ListSelector<LoginProvider> {
	const { theme } = ctx;
	const state = (provider: LoginProvider): string => {
		switch (provider.state) {
			case "configured":
				return theme.fg("success", "✓ configured");
			case "environment":
				return theme.fg("success", "✓ from environment");
			case "unresolved":
				return theme.fg("error", "stored key did not resolve");
			case "not-configured":
				return theme.fg("muted", "not configured");
		}
	};
	return new ListSelector(ctx, {
		title: "Log in",
		subtitle: "Select a provider to log in to",
		items: options.providers,
		label: (provider) => provider.name,
		detail: state,
		searchable: true,
		emptyText: "No providers offer a login",
		onSelect: options.onSelect,
		onCancel: options.onCancel,
	});
}

/** How far the user trusts the project in the working directory. */
export type TrustChoice = "session" | "remember" | "deny";

const TRUST_CHOICES: readonly { readonly choice: TrustChoice; readonly label: string }[] = [
	{ choice: "session", label: "Yes, for this session" },
	{ choice: "remember", label: "Yes, and remember this project" },
	{ choice: "deny", label: "No" },
];

export interface TrustPromptOptions {
	readonly cwd: string;
	readonly onSelect: (choice: TrustChoice) => void;
	/** Dismissing the prompt; the host treats it as no trust. */
	readonly onCancel: () => void;
}

/** The trust prompt: trust the project's extensions, hooks and settings for this session, remember it, or not. */
export function createTrustPrompt(
	ctx: DialogContext,
	options: TrustPromptOptions,
): ListSelector<(typeof TRUST_CHOICES)[number]> {
	return new ListSelector(ctx, {
		title: "Trust this project?",
		subtitle: options.cwd,
		items: TRUST_CHOICES,
		label: (entry) => entry.label,
		onSelect: (entry) => options.onSelect(entry.choice),
		onCancel: options.onCancel,
	});
}

/** A user message on the active path, to fork from. */
export interface ForkCandidate {
	readonly entryId: string;
	readonly text: string;
}

export interface UserMessageSelectorOptions {
	readonly messages: readonly ForkCandidate[];
	readonly onSelect: (entryId: string) => void;
	readonly onCancel: () => void;
}

/** The fork selector: the user messages of the active path, the latest one selected. */
export function createUserMessageSelector(
	ctx: DialogContext,
	options: UserMessageSelectorOptions,
): ListSelector<ForkCandidate> {
	const last = options.messages.at(-1);
	return new ListSelector(ctx, {
		title: "Fork from message",
		subtitle: "Select a user message to copy the active path up to that point into a new session",
		items: options.messages,
		label: (message) => sanitizeLine(message.text).trim(),
		initial: (message) => message === last,
		emptyText: "No user messages found",
		onSelect: (message) => options.onSelect(message.entryId),
		onCancel: options.onCancel,
	});
}
