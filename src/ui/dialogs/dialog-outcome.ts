import { type AnimationDemand, type FrameClock, NO_ANIMATION } from "../status/scheduler.ts";

/** A dialog timeout: the dialog dismisses itself `ms` after it was created, on the host's clock. */
export interface DialogTimeout {
	readonly clock: FrameClock;
	readonly ms: number;
}

export interface DialogOutcomeOptions {
	/** Aborting dismisses the dialog. */
	readonly signal?: AbortSignal;
	readonly timeout?: DialogTimeout;
}

/**
 * How a dialog ends: exactly once, with a value or `undefined` for a dismissal, an abort or an expired timeout. The
 * countdown owns no timer: the host's animation scheduler wakes it (see {@link animationDemand}) and calls
 * {@link checkExpiry} on each frame.
 */
export class DialogOutcome<T> {
	private readonly onDone: (value: T | undefined) => void;
	private readonly signal: AbortSignal | undefined;
	private readonly clock: FrameClock | undefined;
	private readonly deadline: number | undefined;
	private readonly onAbort = () => this.finish(undefined);
	private finished = false;

	constructor(onDone: (value: T | undefined) => void, options: DialogOutcomeOptions = {}) {
		this.onDone = onDone;
		this.signal = options.signal;
		this.clock = options.timeout?.clock;
		this.deadline = options.timeout ? options.timeout.clock.current().now + options.timeout.ms : undefined;
		if (this.signal?.aborted) this.finish(undefined);
		else this.signal?.addEventListener("abort", this.onAbort, { once: true });
	}

	get done(): boolean {
		return this.finished;
	}

	/** Ends the dialog; later calls do nothing. */
	finish(value: T | undefined): void {
		if (this.finished) return;
		this.finished = true;
		this.signal?.removeEventListener("abort", this.onAbort);
		this.onDone(value);
	}

	/** Whole seconds left before the timeout, rounded up; undefined without a timeout. */
	remainingSeconds(): number | undefined {
		if (this.clock === undefined || this.deadline === undefined) return undefined;
		return Math.max(0, Math.ceil((this.deadline - this.clock.current().now) / 1000));
	}

	/** Dismisses the dialog once its timeout has passed. The host calls it on every scheduler frame. */
	checkExpiry(): void {
		if (this.clock !== undefined && this.deadline !== undefined && this.clock.current().now >= this.deadline) {
			this.finish(undefined);
		}
	}

	/** A pending dialog with a timeout needs the once-a-second clock frames. */
	animationDemand(): AnimationDemand {
		return this.deadline !== undefined && !this.finished ? { ...NO_ANIMATION, timers: true } : NO_ANIMATION;
	}
}
