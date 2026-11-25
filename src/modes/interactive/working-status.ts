import { truncateToWidth } from "@better-pi/tui";
import type { WorkingIndicatorOptions } from "../../extensions/types.ts";
import {
	type AnimationDemand,
	type FrameClock,
	NO_ANIMATION,
	type StatusRegion,
	sanitizeText,
} from "../../ui/index.ts";

export class WorkingStatus {
	private readonly region: StatusRegion;
	private readonly clock: FrameClock;
	private message?: string;
	private visible = true;
	private indicator?: WorkingIndicatorOptions;

	constructor(region: StatusRegion, clock: FrameClock) {
		this.region = region;
		this.clock = clock;
	}

	configure(message: string | undefined, visible: boolean, indicator: WorkingIndicatorOptions | undefined): void {
		this.message = message === undefined ? undefined : sanitizeText(message);
		this.visible = visible;
		this.indicator = indicator && { ...indicator, frames: indicator.frames?.slice() };
		const state = this.region.getState();
		if (state?.kind === "working") this.region.setState({ ...state, message: this.message });
	}

	started(startedAt: number): void {
		this.region.setState({ kind: "working", startedAt, message: this.message });
	}

	animationDemand(): AnimationDemand {
		if (this.region.getState()?.kind !== "working") return this.region.animationDemand();
		if (!this.visible || this.indicator?.frames?.length === 0) return NO_ANIMATION;
		if (this.indicator?.frames?.length) return { ...NO_ANIMATION, shimmer: this.indicator.frames.length > 1 };
		return this.region.animationDemand();
	}

	render(width: number): string[] {
		const state = this.region.getState();
		if (state?.kind !== "working") return this.region.render(width);
		const frames = this.indicator?.frames;
		if (!this.visible || frames?.length === 0) return ["", ""];
		if (!frames) return this.region.render(width);
		const now = this.clock.current().now;
		const interval = this.indicator?.intervalMs;
		const frame =
			frames[
				Math.floor(Math.max(0, now - state.startedAt) / (interval && interval > 0 ? interval : 80)) % frames.length
			];
		return ["", truncateToWidth(`${frame ?? ""} ${state.message ?? "Working..."}`, width)];
	}

	invalidate(): void {
		this.region.invalidate();
	}
}
