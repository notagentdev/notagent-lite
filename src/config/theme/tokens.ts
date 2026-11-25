import type { ThemeBg, ThemeColor, ThemeColorValue, ThemeJson } from "../../ui/index.ts";

/** Foreground tokens: pi's set plus the notagent keys of the chat specification. */
export type UiColor = ThemeColor | "badgeText" | "modePlan" | "modeAcceptEdits" | "modeAuto" | "modeYolo";

/** Background tokens: pi's set plus the diff washes and badge backgrounds of the chat specification. */
export type UiBg =
	| ThemeBg
	| "toolDiffAddedBg"
	| "toolDiffRemovedBg"
	| "toolPendingBadgeBg"
	| "toolSuccessBadgeBg"
	| "toolErrorBadgeBg"
	| "customMessageBadgeBg";

export type UiToken = UiColor | UiBg;

interface TokenDescriptor {
	readonly slot: "foreground" | "background";
	/** The token whose value a theme file may leave this one to; absent for required tokens. */
	readonly fallback?: UiToken;
}

const fg: TokenDescriptor = { slot: "foreground" };
const bg: TokenDescriptor = { slot: "background" };

/**
 * Every token in theme-file order. Pi's theme files carry only pi's tokens; the notagent additions are all
 * optional, so pi themes load unchanged. `scrollbarThumb` keeps pi's foreground slot because the extension
 * contract (`ThemeColor`) declares it a foreground token.
 */
export const THEME_TOKENS: Readonly<Record<UiToken, TokenDescriptor>> = {
	accent: fg,
	border: fg,
	borderAccent: fg,
	borderMuted: fg,
	success: fg,
	error: fg,
	warning: fg,
	muted: fg,
	dim: fg,
	text: fg,
	thinkingText: fg,
	badgeText: { slot: "foreground", fallback: "text" },
	scrollbarTrack: { slot: "foreground", fallback: "muted" },
	scrollbarThumb: { slot: "foreground", fallback: "text" },
	selectedBg: bg,
	searchMatchBg: { slot: "background", fallback: "selectedBg" },
	searchMatchText: { slot: "foreground", fallback: "text" },
	userMessageBg: bg,
	userMessageText: fg,
	customMessageBg: bg,
	customMessageText: fg,
	customMessageLabel: fg,
	toolPendingBg: bg,
	toolSuccessBg: bg,
	toolErrorBg: bg,
	toolPendingBadgeBg: { slot: "background", fallback: "toolPendingBg" },
	toolSuccessBadgeBg: { slot: "background", fallback: "toolSuccessBg" },
	toolErrorBadgeBg: { slot: "background", fallback: "toolErrorBg" },
	customMessageBadgeBg: { slot: "background", fallback: "customMessageBg" },
	toolTitle: fg,
	toolOutput: fg,
	mdHeading: fg,
	mdLink: fg,
	mdLinkUrl: fg,
	mdCode: fg,
	mdCodeBlock: fg,
	mdCodeBlockBorder: fg,
	mdQuote: fg,
	mdQuoteBorder: fg,
	mdHr: fg,
	mdListBullet: fg,
	toolDiffAdded: fg,
	toolDiffRemoved: fg,
	toolDiffAddedBg: { slot: "background", fallback: "toolSuccessBg" },
	toolDiffRemovedBg: { slot: "background", fallback: "toolErrorBg" },
	toolDiffContext: fg,
	syntaxComment: fg,
	syntaxKeyword: fg,
	syntaxFunction: fg,
	syntaxVariable: fg,
	syntaxString: fg,
	syntaxNumber: fg,
	syntaxType: fg,
	syntaxOperator: fg,
	syntaxPunctuation: fg,
	thinkingOff: fg,
	thinkingMinimal: fg,
	thinkingLow: fg,
	thinkingMedium: fg,
	thinkingHigh: fg,
	thinkingXhigh: fg,
	thinkingMax: { slot: "foreground", fallback: "thinkingXhigh" },
	bashMode: fg,
	modePlan: { slot: "foreground", fallback: "success" },
	modeAcceptEdits: { slot: "foreground", fallback: "accent" },
	modeAuto: { slot: "foreground", fallback: "warning" },
	modeYolo: { slot: "foreground", fallback: "error" },
};

/** Whether a string names a theme token. */
export function isUiToken(name: string): name is UiToken {
	return Object.hasOwn(THEME_TOKENS, name);
}

export const TOKEN_NAMES: readonly UiToken[] = Object.keys(THEME_TOKENS).filter(isUiToken);

/** A record with one value per token. */
export function tokenRecord<Value>(value: (token: UiToken) => Value): Record<UiToken, Value> {
	const record: Partial<Record<UiToken, Value>> = {};
	for (const token of TOKEN_NAMES) record[token] = value(token);
	if (!isComplete(record)) throw new Error("tokenRecord: a theme token has no value");
	return record;
}

function isComplete<Value>(record: Partial<Record<UiToken, Value>>): record is Record<UiToken, Value> {
	return TOKEN_NAMES.every((token) => record[token] !== undefined);
}

/** Whether a token is painted as a background (`48;…`). */
export function isBackgroundToken(token: UiToken): token is UiBg {
	return THEME_TOKENS[token].slot === "background";
}

/** A theme document in the specification's format: pi's keys, optionally the notagent additions. */
export type UiThemeJson = Omit<ThemeJson, "colors"> & {
	colors: ThemeJson["colors"] & Partial<Record<Exclude<UiToken, keyof ThemeJson["colors"]>, ThemeColorValue>>;
};
