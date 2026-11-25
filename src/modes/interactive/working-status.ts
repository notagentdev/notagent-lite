import { truncateToWidth } from "@notagent-lite/tui";
import type { WorkingIndicatorOptions } from "../../extensions/index.ts";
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
	private indicatorStart?: number;

	constructor(region: StatusRegion, clock: FrameClock) {
		this.region = region;
		this.clock = clock;
	}

	configure(message: string | undefined, visible: boolean, indicator: WorkingIndicatorOptions | undefined): void {
		this.message = message === undefined ? undefined : sanitizeText(message);
		this.visible = visible;
		if (this.indicator !== indicator) {
			this.indicator = indicator;
			this.indicatorStart = undefined;
		}
		const state = this.region.getState();
		if (state?.kind === "working") this.region.setState({ ...state, message: this.message });
	}

	started(startedAt: number): void {
		this.indicatorStart = undefined;
		this.region.setState({ kind: "working", startedAt, message: this.message });
	}

	animationDemand(): AnimationDemand {
		if (this.region.getState()?.kind !== "working") return this.region.animationDemand();
		if (!this.visible || this.indicator?.frames?.length === 0) return NO_ANIMATION;
		if (this.indicator?.frames?.length) {
			if (this.indicator.frames.length === 1) return NO_ANIMATION;
			const { elapsed, interval, now } = this.indicatorTime();
			return { ...NO_ANIMATION, deadline: now + interval - (elapsed % interval) };
		}
		return this.region.animationDemand();
	}

	render(width: number): string[] {
		const state = this.region.getState();
		if (state?.kind !== "working") return this.region.render(width);
		const frames = this.indicator?.frames;
		if (!this.visible || frames?.length === 0) return ["", ""];
		if (!frames) return this.region.render(width);
		const { elapsed, interval } = this.indicatorTime();
		const frame = frames[Math.floor(elapsed / interval) % frames.length];
		return ["", truncateToWidth(`${frame ?? ""} ${state.message ?? "Working..."}`, width)];
	}

	private indicatorTime() {
		const now = this.clock.current().now;
		this.indicatorStart ??= now;
		const configured = this.indicator?.intervalMs;
		const interval = configured && Number.isFinite(configured) && configured >= 1 ? configured : 80;
		return { now, elapsed: Math.max(0, now - this.indicatorStart), interval };
	}

	invalidate(): void {
		this.region.invalidate();
	}
}
