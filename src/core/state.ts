type Phase = "preflight" | "running" | "retry-wait" | "compacting" | "settling";
type Activity = {
	id: number;
	controller: AbortController;
	settlement: PromiseWithResolvers<void>;
};
type State = { phase: "idle" } | ({ phase: Phase } & Activity);

const transitions = {
	idle: ["preflight"],
	preflight: ["running", "compacting", "settling"],
	running: ["retry-wait", "compacting", "settling"],
	"retry-wait": ["running", "settling"],
	compacting: ["preflight", "running", "settling"],
	settling: ["idle"],
} satisfies Record<State["phase"], readonly State["phase"][]>;

export class RuntimeState {
	private state: State = { phase: "idle" };
	private id = 0;
	private readonly onIdle: () => void;

	constructor(onIdle: () => void) {
		this.onIdle = onIdle;
	}

	get phase() {
		return this.state.phase;
	}
	get signal(): AbortSignal | undefined {
		return this.state.phase === "idle" ? undefined : this.state.controller.signal;
	}
	get runId() {
		return this.state.phase === "idle" ? undefined : this.state.id;
	}

	private transition(next: State): void {
		const allowed: readonly State["phase"][] = transitions[this.state.phase];
		if (!allowed.includes(next.phase)) throw new Error(`Cannot transition from ${this.state.phase} to ${next.phase}`);
		this.state = next;
	}

	move(phase: Phase): void {
		if (this.state.phase === "idle") throw new Error("No active session operation");
		this.transition({ ...this.state, phase });
	}

	wait(): Promise<void> {
		return this.state.phase === "idle" ? Promise.resolve() : this.state.settlement.promise;
	}

	cancel(): void {
		if (this.state.phase !== "idle" && this.state.phase !== "settling") this.state.controller.abort();
	}

	run<T>(work: (signal: AbortSignal) => Promise<T>, settled?: (aborted: boolean) => void): Promise<T> {
		if (this.state.phase !== "idle") throw new Error("A session operation is already active");
		const activity = { id: ++this.id, controller: new AbortController(), settlement: Promise.withResolvers<void>() };
		this.transition({ phase: "preflight", ...activity });
		return Promise.resolve()
			.then(() => work(activity.controller.signal))
			.finally(() => {
				this.move("settling");
				this.transition({ phase: "idle" });
				activity.settlement.resolve();
				this.onIdle();
				settled?.(activity.controller.signal.aborted);
			});
	}
}
