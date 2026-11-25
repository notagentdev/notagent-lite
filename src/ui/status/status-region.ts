import type { Component } from "@notagent-lite/tui";
import type { Theme } from "../../config/index.ts";
import { blankRow } from "../text/layout.ts";
import {
	hasIndicatorClock,
	type IndicatorOptions,
	type IndicatorState,
	isIndicatorAnimated,
	renderIndicator,
} from "./indicator.ts";
import { type AnimationDemand, type FrameClock, NO_ANIMATION } from "./scheduler.ts";

/**
 * The status region between the pending messages and the editor: two blank rows while idle, the working
 * indicator (blank row + `* Working...`) while a run is active, and the settled `* Worked for …` row after it.
 * It is always at least two rows high, so the editor does not jump.
 */
export class StatusRegion implements Component {
	private readonly clock: FrameClock;
	private readonly options: IndicatorOptions;
	private theme: Theme;
	private state: IndicatorState | undefined;

	constructor(theme: Theme, clock: FrameClock, options: IndicatorOptions) {
		this.theme = theme;
		this.clock = clock;
		this.options = options;
	}

	/** Shows an indicator, or the idle rows for `undefined`. */
	setState(state: IndicatorState | undefined): void {
		this.state = state;
	}

	getState(): IndicatorState | undefined {
		return this.state;
	}

	setTheme(theme: Theme): void {
		this.theme = theme;
	}

	/** What the region needs from the scheduler. */
	animationDemand(): AnimationDemand {
		if (this.state === undefined) return NO_ANIMATION;
		return {
			shimmer: isIndicatorAnimated(this.theme, this.state),
			blink: false,
			timers: hasIndicatorClock(this.state),
		};
	}

	render(width: number): string[] {
		if (this.state === undefined) return [blankRow(width), blankRow(width)];
		return renderIndicator(this.theme, this.state, this.clock.current().now, width, this.options);
	}

	invalidate(): void {
		// Nothing to drop: every render draws from the current state and frame time.
	}
}
