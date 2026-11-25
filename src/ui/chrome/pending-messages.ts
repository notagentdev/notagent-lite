import type { Component } from "@notagent-lite/tui";
import type { Theme } from "../../config/index.ts";
import { blankRow, fitLine, truncateLine } from "../text/layout.ts";
import { sanitizeLine } from "../text/sanitize.ts";

/** Messages queued while the agent runs. */
export interface PendingMessagesState {
	readonly steering: readonly string[];
	readonly followUp: readonly string[];
	/** Display text of the dequeue key, capitalised: `Alt+Up`, `Option+Up` on macOS. */
	readonly dequeueKey: string;
}

/**
 * The pending-messages region above the status: nothing while the queue is empty, otherwise a blank row, one dim
 * truncated row per queued message (`Steering: …`, `Follow-up: …`) and `↳ <key> to edit all queued messages`.
 */
export class PendingMessages implements Component {
	private theme: Theme;
	private state: PendingMessagesState = { steering: [], followUp: [], dequeueKey: "" };

	constructor(theme: Theme) {
		this.theme = theme;
	}

	setState(state: PendingMessagesState): void {
		this.state = state;
	}

	setTheme(theme: Theme): void {
		this.theme = theme;
	}

	render(width: number): string[] {
		const { steering, followUp, dequeueKey } = this.state;
		if (steering.length === 0 && followUp.length === 0) return [];
		const lines = [
			...steering.map((message) => `Steering: ${message}`),
			...followUp.map((message) => `Follow-up: ${message}`),
			`↳ ${dequeueKey} to edit all queued messages`,
		];
		return [blankRow(width), ...lines.map((line) => this.row(line, width))];
	}

	invalidate(): void {
		// Nothing is cached: the rows are drawn from the state on every render.
	}

	/** `TruncatedText(padX 1)`: the first line only, cut with `...` to `W - 2`. */
	private row(text: string, width: number): string {
		const firstLine = sanitizeLine(text.split(/\r?\n/)[0] ?? "");
		return fitLine(` ${truncateLine(this.theme.fg("dim", firstLine), Math.max(1, width - 2))}`, width);
	}
}
