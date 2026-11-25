import { type Component, truncateToWidth, visibleWidth } from "@notagent-lite/tui";
import type { Theme } from "../../config/index.ts";
import { formatTokenCount } from "../text/format.ts";
import { blankRow } from "../text/layout.ts";
import { shortenHome } from "../text/paths.ts";
import { sanitizeLine } from "../text/sanitize.ts";

/** Token and cost totals over the whole session (assistant messages, tool results, summaries, compactions). */
export interface FooterUsage {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly cost: number;
}

/** Prompt token counts of the latest assistant message, for the cache hit rate. */
export interface FooterPrompt {
	readonly input: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
}

/** Everything the footer shows, as plain data. */
export interface FooterState {
	readonly usage: FooterUsage;
	/** Absent when the latest assistant message carried no usage. */
	readonly latestPrompt?: FooterPrompt;
	/** Subscription providers show no cost. */
	readonly subscription: boolean;
	/** Context fill in percent, or undefined while unknown (after a compaction, until the next response). */
	readonly contextPercent: number | undefined;
	readonly contextWindow: number;
	readonly model?: { readonly id: string; readonly provider: string; readonly reasoning: boolean };
	readonly thinkingLevel: string;
	/** Providers with available models; the provider name is shown when there is more than one. */
	readonly providerCount: number;
	/** Running background shells. */
	readonly backgroundShells: number;
	/** Working directory and branch, when `showWorkspaceInFooter` is on. */
	readonly workspace?: { readonly cwd: string; readonly homeDir?: string; readonly branch?: string };
	readonly sessionName?: string;
}

const PADDING = 2;
const MIN_GAP = 2;

/**
 * The footer: the stats row (tokens, cache, cost, context fill on the left, model and thinking level right-aligned)
 * and, when there is one, the location row. Rows start with two spaces and keep two columns free on the right.
 */
export class Footer implements Component {
	private theme: Theme;
	private state: FooterState;

	constructor(theme: Theme, state: FooterState) {
		this.theme = theme;
		this.state = state;
	}

	setState(state: FooterState): void {
		this.state = state;
	}

	setTheme(theme: Theme): void {
		this.theme = theme;
	}

	render(width: number): string[] {
		const padding = Math.min(PADDING, Math.floor(width / 2));
		const contentWidth = Math.max(0, width - padding * 2);
		const indent = blankRow(padding);
		const rows = [indent + this.statsRow(contentWidth)];
		const location = this.locationText();
		if (location !== "") {
			const dimmed = this.theme.fg("dim", location);
			rows.push(indent + truncateToWidth(dimmed, contentWidth, this.theme.fg("dim", "...")));
		}
		return rows;
	}

	invalidate(): void {
		// Nothing is cached: the rows are drawn from the state on every render.
	}

	private statsRow(contentWidth: number): string {
		const { theme } = this;
		let left = this.leftParts().join(" ");
		if (visibleWidth(left) > contentWidth) left = truncateToWidth(left, contentWidth, "...");
		const leftWidth = visibleWidth(left);
		const right = this.rightText(leftWidth, contentWidth);
		let remainder = "";
		if (leftWidth + MIN_GAP + visibleWidth(right) <= contentWidth) {
			remainder = blankRow(contentWidth - leftWidth - visibleWidth(right)) + right;
		} else if (contentWidth - leftWidth - MIN_GAP > 0) {
			const cut = truncateToWidth(right, contentWidth - leftWidth - MIN_GAP, "");
			remainder = blankRow(contentWidth - leftWidth - visibleWidth(cut)) + cut;
		}
		// Each part is dimmed on its own: a coloured context figure closes with ESC[39m, which would end an outer
		// dim early. What follows such a figure inside the left part is in the default colour, as in notagent.
		return theme.fg("dim", left) + (remainder === "" ? "" : theme.fg("dim", remainder));
	}

	private leftParts(): string[] {
		const { theme, state } = this;
		const { usage } = state;
		const parts: string[] = [];
		if (usage.input !== 0) parts.push(`↑${formatTokenCount(usage.input)}`);
		if (usage.output !== 0) parts.push(`↓${formatTokenCount(usage.output)}`);
		if (usage.cacheRead !== 0) parts.push(`R${formatTokenCount(usage.cacheRead)}`);
		if (usage.cacheWrite !== 0) parts.push(`W${formatTokenCount(usage.cacheWrite)}`);
		const rate = lastRequestCacheHitRate(state.latestPrompt);
		if ((usage.cacheRead > 0 || usage.cacheWrite > 0) && rate !== undefined) parts.push(`CHR${rate.toFixed(1)}%`);
		if (!state.subscription && usage.cost !== 0) parts.push(`$${usage.cost.toFixed(3)}`);
		const hasMeasuredUsage = usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0;
		const percent = state.contextPercent ?? (state.contextWindow === 0 || !hasMeasuredUsage ? 0 : undefined);
		const window = formatTokenCount(state.contextWindow);
		const context = percent === undefined ? `?/${window}` : `${percent.toFixed(1)}%/${window}`;
		if (percent !== undefined && percent > 90) parts.push(theme.fg("error", context));
		else if (percent !== undefined && percent > 70) parts.push(theme.fg("warning", context));
		else parts.push(context);
		return parts;
	}

	/** `model • level` plus running shells; `(provider) ` in front when several providers exist and it fits. */
	private rightText(leftWidth: number, contentWidth: number): string {
		const { theme, state } = this;
		const model = state.model;
		let right = model ? sanitizeLine(model.id) : "no-model";
		if (model?.reasoning) right += state.thinkingLevel === "off" ? " • thinking off" : ` • ${state.thinkingLevel}`;
		if (state.backgroundShells > 0) right += ` • ${theme.fg("accent", `${state.backgroundShells} bash`)}`;
		if (state.providerCount > 1 && model) {
			const withProvider = `(${sanitizeLine(model.provider)}) ${right}`;
			if (leftWidth + MIN_GAP + visibleWidth(withProvider) <= contentWidth) return withProvider;
		}
		return right;
	}

	private locationText(): string {
		const { workspace, sessionName } = this.state;
		const parts: string[] = [];
		if (workspace) {
			const cwd = shortenHome(sanitizeLine(workspace.cwd), workspace.homeDir);
			parts.push(workspace.branch ? `${cwd} (${sanitizeLine(workspace.branch)})` : cwd);
		}
		if (sessionName) parts.push(sanitizeLine(sessionName));
		return parts.join(" • ");
	}
}

/** cacheRead / (input + cacheRead + cacheWrite) of the latest prompt, in percent. */
export function lastRequestCacheHitRate(prompt: FooterPrompt | undefined): number | undefined {
	if (prompt === undefined) return undefined;
	const total = prompt.input + prompt.cacheRead + prompt.cacheWrite;
	return total > 0 ? (prompt.cacheRead / total) * 100 : undefined;
}
