import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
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
	readonly thinkingLevel: ThinkingLevel;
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
		const indent = this.theme.fg("dim", blankRow(padding));
		const rows = [indent + this.statsRow(contentWidth)];
		const location = this.locationText();
		if (location !== "") {
			rows.push(indent + truncateToWidth(location, contentWidth, this.theme.fg("dim", "...")));
		}
		return rows;
	}

	invalidate(): void {
		// Nothing is cached: the rows are drawn from the state on every render.
	}

	private statsRow(contentWidth: number): string {
		const { theme } = this;
		let left = this.leftParts().join(theme.fg("dim", " "));
		let leftWidth = visibleWidth(left);
		if (leftWidth > contentWidth) {
			left = truncateToWidth(left, contentWidth, theme.fg("dim", "..."));
			leftWidth = visibleWidth(left);
		}
		const available = contentWidth - leftWidth - MIN_GAP;
		if (available < 0) return left;
		const right = this.rightText(leftWidth, contentWidth);
		const rightWidth = visibleWidth(right);
		if (available === 0 && rightWidth > 0) return left;
		const cut = rightWidth <= available ? right : truncateToWidth(right, available, "");
		const cutWidth = cut === right ? rightWidth : visibleWidth(cut);
		return left + theme.fg("dim", blankRow(contentWidth - leftWidth - cutWidth)) + cut;
	}

	private leftParts(): string[] {
		const { theme, state } = this;
		const { usage } = state;
		const parts: string[] = [];
		if (usage.input !== 0) parts.push(theme.fg("muted", `↑${formatTokenCount(usage.input)}`));
		if (usage.output !== 0) parts.push(theme.fg("muted", `↓${formatTokenCount(usage.output)}`));
		if (usage.cacheRead !== 0) parts.push(theme.fg("muted", `R${formatTokenCount(usage.cacheRead)}`));
		if (usage.cacheWrite !== 0) parts.push(theme.fg("muted", `W${formatTokenCount(usage.cacheWrite)}`));
		const rate = lastRequestCacheHitRate(state.latestPrompt);
		if ((usage.cacheRead > 0 || usage.cacheWrite > 0) && rate !== undefined) {
			const color = rate >= 90 ? "success" : rate >= 70 ? "warning" : "error";
			parts.push(theme.fg(color, `CHR${rate.toFixed(1)}%`));
		}
		if (!state.subscription && usage.cost !== 0) parts.push(theme.fg("muted", `$${usage.cost.toFixed(3)}`));
		const hasMeasuredUsage = usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0;
		const percent = state.contextPercent ?? (state.contextWindow === 0 || !hasMeasuredUsage ? 0 : undefined);
		const window = formatTokenCount(state.contextWindow);
		const context = percent === undefined ? `?/${window}` : `${percent.toFixed(1)}%/${window}`;
		if (percent !== undefined && percent > 90) parts.push(theme.fg("error", context));
		else if (percent !== undefined && percent > 70) parts.push(theme.fg("warning", context));
		else parts.push(theme.fg("muted", context));
		return parts;
	}

	/** `model • level` plus running shells; `(provider) ` in front when several providers exist and it fits. */
	private rightText(leftWidth: number, contentWidth: number): string {
		const { theme, state } = this;
		const { model, thinkingLevel } = state;
		const separator = theme.fg("dim", " • ");
		let right = model ? theme.style(sanitizeLine(model.id), { fg: "text", bold: true }) : theme.fg("dim", "no-model");
		if (model?.reasoning) {
			const label = thinkingLevel === "off" ? theme.bold("thinking off") : thinkingLevel;
			right += separator + theme.getThinkingBorderColor(thinkingLevel)(label);
		}
		if (state.backgroundShells > 0) right += separator + theme.fg("borderAccent", `${state.backgroundShells} bash`);
		if (state.providerCount > 1 && model) {
			const withProvider = theme.fg("dim", `(${sanitizeLine(model.provider)}) `) + right;
			if (leftWidth + MIN_GAP + visibleWidth(withProvider) <= contentWidth) return withProvider;
		}
		return right;
	}

	private locationText(): string {
		const { theme, state } = this;
		const { workspace, sessionName } = state;
		const parts: string[] = [];
		if (workspace) {
			const cwd = shortenHome(sanitizeLine(workspace.cwd), workspace.homeDir);
			let location = cwd === "" ? "" : theme.fg("border", cwd);
			if (workspace.branch) {
				location += theme.fg("dim", " (") + theme.fg("muted", sanitizeLine(workspace.branch)) + theme.fg("dim", ")");
			}
			parts.push(location);
		}
		if (sessionName) {
			const name = sanitizeLine(sessionName);
			parts.push(name === "" ? "" : theme.fg("success", name));
		}
		return parts.join(theme.fg("dim", " • "));
	}
}

/** cacheRead / (input + cacheRead + cacheWrite) of the latest prompt, in percent. */
export function lastRequestCacheHitRate(prompt: FooterPrompt | undefined): number | undefined {
	if (prompt === undefined) return undefined;
	const total = prompt.input + prompt.cacheRead + prompt.cacheWrite;
	return total > 0 ? (prompt.cacheRead / total) * 100 : undefined;
}
