import { writePreviewLines } from "../../src/tools/index.ts";
import type { ChatEnvironment } from "../../src/ui/transcript/context.ts";
import type { AssistantItem, ToolItem, TranscriptItem } from "../../src/ui/transcript/items.ts";
import { Transcript } from "../../src/ui/transcript/transcript.ts";
import type { KeybindingHints } from "../../src/ui/types.ts";
import { darkTheme } from "./helpers.ts";

export const ENV: ChatEnvironment = {
	outputPad: 1,
	cwd: "/work",
	homeDir: "/home/dev",
	hyperlinks: false,
	showImages: false,
	imageWidthCells: 60,
	defaultBashTimeoutSeconds: 600,
};

export const HINTS: KeybindingHints = {
	keyText: () => "ctrl+o",
	keyHint: (keybinding, description) => `${keybinding} ${description}`,
};

/** A mutable clock for tests. */
export class TestClock {
	now = 0;
	blinkOn = true;

	current() {
		return { now: this.now, blinkOn: this.blinkOn };
	}
}

export interface Harness {
	readonly transcript: Transcript;
	readonly clock: TestClock;
}

export function harness(env: Partial<ChatEnvironment> = {}): Harness {
	const clock = new TestClock();
	const transcript = new Transcript({ theme: darkTheme(), clock, hints: HINTS, env: { ...ENV, ...env } });
	return { transcript, clock };
}

/** Renders one item alone in a fresh transcript. */
export function renderAlone(
	item: TranscriptItem,
	width: number,
	options: { expanded?: boolean; now?: number; blinkOn?: boolean; env?: Partial<ChatEnvironment> } = {},
): readonly string[] {
	const { transcript, clock } = harness(options.env);
	clock.now = options.now ?? 0;
	clock.blinkOn = options.blinkOn ?? true;
	transcript.setExpanded(options.expanded ?? false);
	transcript.upsert(item);
	return transcript.render(width);
}

export function assistant(content: AssistantItem["content"], extra: Partial<AssistantItem> = {}): AssistantItem {
	return { kind: "assistant", id: "a", revision: 1, content, stopReason: "stop", streaming: false, ...extra };
}

export function tool(toolName: string, args: Record<string, unknown>, extra: Partial<ToolItem> = {}): ToolItem {
	return {
		kind: "tool",
		id: "t",
		revision: 1,
		toolCallId: "call-1",
		toolName,
		args,
		writePreview:
			toolName === "write" && typeof args.content === "string" ? writePreviewLines(args.content) : undefined,
		argsComplete: true,
		status: "queued",
		partial: false,
		...extra,
	};
}

export function textResult(text: string, isError = false, details?: unknown): ToolItem["result"] {
	return { content: [{ type: "text", text }], isError, details };
}
