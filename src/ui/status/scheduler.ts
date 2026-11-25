import { SHIMMER_FRAME_MS } from "./shimmer.ts";

/** The time one frame is drawn at. Every running dot of a frame shares `blinkOn`. */
export interface FrameTime {
	readonly now: number;
	/** False during the hidden half of the running-dot blink. */
	readonly blinkOn: boolean;
}

/** Where components read the current frame's time; they never read the clock themselves. */
export interface FrameClock {
	current(): FrameTime;
}

/** What is animating, so the scheduler knows how often it must wake. */
export interface AnimationDemand {
	/** A shimmering status message: a frame every 32 ms. */
	readonly shimmer: boolean;
	/** A visible running dot: a frame at every blink edge. */
	readonly blink: boolean;
	/** A running time that is shown in seconds: a check every 250 ms. */
	readonly timers: boolean;
	/** Absolute deadline for a caller-defined frame cadence. */
	readonly deadline?: number;
}

export const NO_ANIMATION: AnimationDemand = { shimmer: false, blink: false, timers: false };

/** The clock and timer functions the scheduler runs on; the host passes the real ones. */
export interface TimerHost<Handle> {
	now(): number;
	setTimeout(callback: () => void, ms: number): Handle;
	clearTimeout(handle: Handle): void;
}

/** The running dot is visible for the first half of every 1200 ms period. */
export const BLINK_PERIOD_MS = 1200;
const BLINK_HALF_MS = BLINK_PERIOD_MS / 2;
const TIMER_CHECK_MS = 250;

/** Merges the demands of several views. */
export function mergeDemand(...demands: readonly AnimationDemand[]): AnimationDemand {
	const deadlines = demands.flatMap(({ deadline }) => (deadline === undefined ? [] : [deadline]));
	return {
		...(deadlines.length ? { deadline: Math.min(...deadlines) } : {}),
		shimmer: demands.some((demand) => demand.shimmer),
		blink: demands.some((demand) => demand.blink),
		timers: demands.some((demand) => demand.timers),
	};
}

/**
 * The only owner of animation timers. The host starts and stops it and tells it what animates; it wakes exactly
 * as often as the current demand needs (32 ms for a shimmer, each blink edge, every 250 ms for running times),
 * takes the frame time once per wake-up, and calls `onFrame` so the host can request a render. Nothing runs while
 * nothing animates or while it is stopped.
 */
export class AnimationScheduler<Handle = ReturnType<typeof setTimeout>> implements FrameClock {
	private readonly host: TimerHost<Handle>;
	private readonly onFrame: () => void;
	private readonly epoch: number;
	private demand: AnimationDemand = NO_ANIMATION;
	private blinkAllowed = true;
	private running = false;
	private timer: Handle | undefined;
	private frame: FrameTime;

	constructor(host: TimerHost<Handle>, onFrame: () => void) {
		this.host = host;
		this.onFrame = onFrame;
		this.epoch = host.now();
		this.frame = { now: this.epoch, blinkOn: true };
	}

	current(): FrameTime {
		return this.frame;
	}

	start(): void {
		this.running = true;
		this.refresh();
		this.schedule();
	}

	stop(): void {
		this.running = false;
		this.cancel();
	}

	/** Whether running dots may blink: only while the terminal has focus and no dialog covers the transcript. */
	setBlinkAllowed(allowed: boolean): void {
		this.blinkAllowed = allowed;
		this.refresh();
		this.schedule();
	}

	setDemand(demand: AnimationDemand): void {
		this.demand = demand;
		this.refresh();
		this.schedule();
	}

	/** Whether a wake-up is pending. */
	isScheduled(): boolean {
		return this.timer !== undefined;
	}

	private refresh(): void {
		const now = this.host.now();
		const blinkOn = !this.blinkAllowed || (now - this.epoch) % BLINK_PERIOD_MS < BLINK_HALF_MS;
		this.frame = { now, blinkOn };
	}

	private schedule(): void {
		this.cancel();
		if (!this.running) return;
		const delay = this.nextDelay();
		if (delay === undefined) return;
		this.timer = this.host.setTimeout(() => {
			this.timer = undefined;
			this.refresh();
			if (this.demand.deadline !== undefined && this.demand.deadline <= this.frame.now) {
				this.demand = { ...this.demand, deadline: undefined };
			}
			this.onFrame();
			this.schedule();
		}, delay);
	}

	private nextDelay(): number | undefined {
		const delays: number[] = [];
		if (this.demand.shimmer) delays.push(SHIMMER_FRAME_MS);
		if (this.demand.deadline !== undefined) delays.push(Math.max(1, this.demand.deadline - this.frame.now));
		if (this.demand.timers) delays.push(TIMER_CHECK_MS);
		if (this.demand.blink && this.blinkAllowed) {
			delays.push(BLINK_HALF_MS - ((this.frame.now - this.epoch) % BLINK_HALF_MS));
		}
		return delays.length === 0 ? undefined : Math.min(...delays);
	}

	private cancel(): void {
		if (this.timer === undefined) return;
		this.host.clearTimeout(this.timer);
		this.timer = undefined;
	}
}
