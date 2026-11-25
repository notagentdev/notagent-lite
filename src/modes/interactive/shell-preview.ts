import { Container } from "@notagent-lite/tui";
import type { RuntimeEvent, SessionRuntime } from "../../core/index.ts";
import { type BashModeItem, NO_ANIMATION, type Theme, Transcript, type TranscriptOptions } from "../../ui/index.ts";

export class ShellPreview {
	readonly slot = new Container();
	private readonly runtime: SessionRuntime;
	private readonly view: () => TranscriptOptions;
	private readonly changed: () => void;
	private readonly warn: (message: string) => void;
	private readonly pending = new Map<Transcript, BashModeItem>();
	private running?: Transcript;
	private expanded = false;

	constructor(
		runtime: SessionRuntime,
		view: () => TranscriptOptions,
		changed: () => void,
		warn: (message: string) => void,
	) {
		this.runtime = runtime;
		this.view = view;
		this.changed = changed;
		this.warn = warn;
	}

	animationDemand() {
		return this.running?.animationDemand() ?? NO_ANIMATION;
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		for (const preview of this.pending.keys()) preview.setExpanded(expanded);
	}

	setTheme(theme: Theme): void {
		for (const preview of this.pending.keys()) preview.setTheme(theme);
	}

	event(event: RuntimeEvent): void {
		if (event.type !== "message_end" || event.message.role !== "bashExecution") return;
		const { command, excludeFromContext } = event.message;
		for (const [preview, item] of this.pending) {
			if (item.command !== command || item.excludeFromContext !== (excludeFromContext === true)) continue;
			this.remove(preview);
			break;
		}
	}

	clear(): void {
		this.running = undefined;
		this.pending.clear();
		this.slot.clear();
	}

	async execute(text: string): Promise<void> {
		const excluded = text.startsWith("!!");
		const command = text.slice(excluded ? 2 : 1).trimStart();
		if (!command) throw new Error("Enter a shell command after !");
		if (this.runtime.isBashRunning) throw new Error("A shell command is already running");

		const item: BashModeItem = {
			kind: "bashMode",
			id: "shell",
			revision: 0,
			command,
			excludeFromContext: excluded,
			status: "running",
			cancelled: false,
			output: "",
		};
		const preview = new Transcript(this.view());
		preview.setExpanded(this.expanded);
		this.slot.addChild(preview);
		this.pending.set(preview, item);
		this.running = preview;
		let output = "";
		let revision = 0;
		const update = (delta: string) => {
			if (!this.pending.has(preview)) return;
			output = (output + delta).slice(-64 * 1024);
			preview.upsert({ ...item, output, revision: ++revision });
			this.changed();
		};
		update("");
		try {
			const result = await this.runtime.executeUserShell(text, update);
			if (this.pending.has(preview)) {
				const status = result.cancelled || result.exitCode !== 0 ? "error" : "success";
				preview.upsert({ ...item, ...result, revision: ++revision, status });
			}
			if (result.fullOutputError) this.warn(result.fullOutputError);
		} catch (error) {
			this.remove(preview);
			throw error;
		} finally {
			if (this.running === preview) this.running = undefined;
			this.changed();
		}
	}

	private remove(preview: Transcript): void {
		if (this.running === preview) this.running = undefined;
		this.pending.delete(preview);
		this.slot.removeChild(preview);
	}
}
