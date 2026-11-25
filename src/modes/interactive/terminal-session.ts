import type { TuiAltScreen, TuiMainScreen } from "@notagent-lite/tui";

export type InteractiveRenderer = TuiAltScreen | TuiMainScreen;

export interface TerminalSessionOptions {
	readonly tui: InteractiveRenderer;
	readonly signal: AbortSignal;
	onStart(): void;
	onStop(): void;
}

export class TerminalSession {
	private readonly options: TerminalSessionOptions;
	private active = false;
	private handoff?: Promise<void>;

	constructor(options: TerminalSessionOptions) {
		this.options = options;
	}

	get started(): boolean {
		return this.active;
	}

	start(): void {
		this.active = true;
		this.options.tui.start();
		this.options.onStart();
	}

	async stop(preserveScreen: boolean): Promise<void> {
		if (!this.active) return;
		this.active = false;
		const { tui, onStop } = this.options;
		onStop();
		await release(tui, preserveScreen);
	}

	transfer(work: () => Promise<void>): Promise<void> {
		if (this.handoff) return Promise.reject(new Error("The terminal is already in use"));
		const { signal } = this.options;
		this.handoff = (async () => {
			try {
				await this.stop(true);
				signal.throwIfAborted();
				await work();
			} finally {
				if (!signal.aborted) this.start();
			}
		})().finally(() => {
			this.handoff = undefined;
		});
		return this.handoff;
	}

	async waitForHandoff(): Promise<void> {
		await this.handoff;
	}
}

async function release(tui: InteractiveRenderer, preserveScreen: boolean): Promise<void> {
	const terminal = tui.terminal;
	const failures: unknown[] = [];
	try {
		await terminal.drainInput();
	} catch (error) {
		failures.push(error);
	}
	try {
		tui.stop({ preserveScreen });
	} catch (error) {
		failures.push(error);
		try {
			terminal.stop();
		} catch (fallback) {
			failures.push(fallback);
		}
	}
	try {
		terminal.showCursor();
		await terminal.drainOutput?.();
	} catch (error) {
		failures.push(error);
	}
	if (failures.length) throw new AggregateError(failures, "Terminal restoration failed");
}
