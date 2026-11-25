import { basename } from "node:path";

export class WindowTitle {
	private timer?: NodeJS.Timeout;
	private working = false;
	private phase = 0;
	private extensionTitle?: string;
	private readonly write: (title: string) => void;
	private readonly state: () => { name?: string; cwd: string };

	constructor(write: (title: string) => void, state: () => { name?: string; cwd: string }) {
		this.write = write;
		this.state = state;
	}

	refresh(): void {
		if (this.extensionTitle !== undefined) {
			this.write(this.extensionTitle);
			return;
		}
		const { name, cwd } = this.state();
		const indicator = this.working ? (this.phase === 0 ? "◐ " : "◑ ") : "";
		this.write(`${indicator}${name || "notagent-lite"} · ${basename(cwd) || cwd}`);
	}

	setExtensionTitle(title: string | undefined): void {
		this.extensionTitle = title;
		this.refresh();
	}

	start(): void {
		if (this.working && !this.timer) {
			this.timer = setInterval(() => {
				this.phase = 1 - this.phase;
				this.refresh();
			}, 1000);
			this.timer.unref();
		}
		this.refresh();
	}

	stop(): void {
		clearInterval(this.timer);
		this.timer = undefined;
	}

	setWorking(working: boolean, terminalActive: boolean): void {
		if (working === this.working) return;
		this.working = working;
		this.phase = 0;
		if (!working) this.stop();
		if (terminalActive) this.start();
	}
}
