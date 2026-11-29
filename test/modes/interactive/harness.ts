import { type ProgramStatus, stripTerminalSequences, TuiAltScreen } from "@notagent-lite/tui";
import { expect, vi } from "vitest";
import { SettingsManager } from "../../../src/config/index.ts";
import type { SessionRuntime } from "../../../src/core/index.ts";
import { InteractiveApp, type InteractiveModeOptions } from "../../../src/modes/interactive/index.ts";
import { TestTerminal } from "../../ui/helpers.ts";

export class RecordingTerminal extends TestTerminal {
	private input?: (data: string) => void;
	readonly statuses: ProgramStatus[] = [];

	override setProgramStatus(status?: ProgramStatus): void {
		super.setProgramStatus();
		if (status) this.statuses.push(status);
	}

	override start(input?: (data: string) => void): void {
		super.start();
		this.input = input;
	}

	override stop(): void {
		this.input = undefined;
		super.stop();
	}

	key(data: string): void {
		if (!this.input) throw new Error("Test terminal is stopped");
		this.input(data);
	}

	queueFollowUp(): void {
		// Windows uses Ctrl+Q because consoles cannot reliably distinguish Alt+Enter.
		this.key(process.platform === "win32" ? "\x11" : "\x1b\r");
	}

	dequeue(): void {
		// Windows uses Alt+Q for dequeue in place of Alt+Up.
		this.key(process.platform === "win32" ? "\x1bq" : "\x1b[1;3A");
	}

	enter(text: string): void {
		if (text) this.key(`\x1b[200~${text}\x1b[201~`);
		this.key("\r");
	}
}

// A soft wrap replaces a space between words or splits a long word without adding a space.
export function wrappedText(text: string): RegExp {
	const escapeRegex = (character: string) => character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const wrap = "\n +";
	const words = text.split(" ").map((word) => [...word].map(escapeRegex).join(`(?:${wrap})?`));
	return new RegExp(words.join(`(?: |${wrap})`));
}

export async function start(
	runtime: SessionRuntime,
	options: InteractiveModeOptions & {
		testSessionNaming?: boolean;
		testHistory?: boolean;
		testNotifications?: boolean;
	} = {},
	waitTimeoutMs?: number,
) {
	const { testSessionNaming, testHistory, testNotifications, ...appOptions } = options;
	const seen = new Set<SettingsManager>();
	const configure = () => {
		const manager = runtime.settingsManager;
		if (!(manager instanceof SettingsManager)) throw new Error("Interactive test requires a SettingsManager");
		if (seen.has(manager)) return;
		seen.add(manager);
		manager.applyOverrides({
			...(!testSessionNaming && { autoSessionName: false }),
			...(!testHistory && { history: { persistence: "none" } }),
			...(!testNotifications && { notifications: { enabled: false } }),
		});
	};
	configure();
	const unsubscribe = runtime.subscribe(configure);
	const terminal = options.terminal instanceof RecordingTerminal ? options.terminal : new RecordingTerminal();
	terminal.columns = 110;
	const app = new InteractiveApp(runtime, {
		agentDir: runtime.sessionManager.getCwd(),
		readKeybindings: () => undefined,
		...appOptions,
		terminal: appOptions.terminal ?? terminal,
	});
	const closed = app.run().finally(unsubscribe);
	const screen = () => {
		app.tui.renderNow();
		const lines = app.tui instanceof TuiAltScreen ? app.tui.getScreenLines() : app.tui.render(terminal.columns);
		return lines.map((line) => stripTerminalSequences(line).trimEnd()).join("\n");
	};
	const see = (text: string | RegExp) =>
		vi.waitFor(
			() => {
				if (typeof text === "string") expect(screen()).toContain(text);
				else expect(screen()).toMatch(text);
			},
			{ timeout: waitTimeoutMs ?? 3000 },
		);
	const startupWait = waitTimeoutMs === undefined ? undefined : { timeout: waitTimeoutMs };
	await vi.waitFor(() => expect(terminal.output).toContain("start"), startupWait);
	await vi.waitFor(() => expect(app.isAcceptingInput).toBe(true), startupWait);
	return {
		terminal,
		app,
		closed,
		screen,
		see,
		seeWrapped: (text: string) => see(wrappedText(text)),
		async quit() {
			terminal.key("\x15");
			terminal.enter("/quit");
			expect(await closed).toBe(0);
			expect(terminal.output).toContain("drain");
			expect(terminal.output.slice(-4)).toContain("stop");
			expect(terminal.output.at(-1)).toBe("show");
		},
	};
}
