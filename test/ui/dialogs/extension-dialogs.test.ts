import { TuiMainScreen } from "@notagent-lite/tui";
import { describe, expect, it } from "vitest";
import { EditorDialog, type ExternalEditResult } from "../../../src/ui/dialogs/editor-dialog.ts";
import { InputDialog } from "../../../src/ui/dialogs/input-dialog.ts";
import { createConfirmDialog, SelectDialog } from "../../../src/ui/dialogs/select-dialog.ts";
import { expectExactWidth, frame, TestTerminal, WIDTHS } from "../helpers.ts";
import { dialogContext, KEY, typeText } from "./dialog-helpers.ts";

class Clock {
	now = 0;
	current() {
		return { now: this.now, blinkOn: true };
	}
}

describe("select dialog", () => {
	it("draws title, options and hints inside border rules", () => {
		const ctx = dialogContext();
		const dialog = new SelectDialog(ctx, { title: "Pick", options: ["one", "two"], onDone: () => undefined });
		const rows = dialog.render(40);
		expect(frame(rows)).toEqual([
			"─".repeat(40),
			"",
			" Pick",
			"",
			" → one",
			"   two",
			"",
			" ↑↓ navigate  enter select",
			" escape/ctrl+c cancel",
			"",
			"─".repeat(40),
		]);
		expect(rows[0]).toBe(ctx.theme.fg("border", "─".repeat(40)));
		expect(rows[2]).toContain(ctx.theme.fg("accent", ctx.theme.bold("Pick")));
		expect(rows[4]).toContain(ctx.theme.fg("accent", "one"));
	});

	it("selects with the arrow keys and confirm, wrapping around", () => {
		const results: (string | undefined)[] = [];
		const dialog = new SelectDialog(dialogContext(), {
			title: "Pick",
			options: ["a", "b", "c"],
			onDone: (value) => results.push(value),
		});
		dialog.handleInput(KEY.up);
		dialog.handleInput(KEY.enter);
		dialog.handleInput(KEY.enter);
		expect(results).toEqual(["c"]);
	});

	it("resolves undefined on cancel, on abort and when the countdown expires", () => {
		const cancelled: (string | undefined)[] = [];
		new SelectDialog(dialogContext(), {
			title: "t",
			options: ["a"],
			onDone: (value) => cancelled.push(value),
		}).handleInput(KEY.escape);
		expect(cancelled).toEqual([undefined]);

		const controller = new AbortController();
		const aborted: (string | undefined)[] = [];
		new SelectDialog(dialogContext(), {
			title: "t",
			options: ["a"],
			signal: controller.signal,
			onDone: (value) => aborted.push(value),
		});
		controller.abort();
		expect(aborted).toEqual([undefined]);

		const clock = new Clock();
		const expired: (string | undefined)[] = [];
		const dialog = new SelectDialog(dialogContext(), {
			title: "Pick",
			options: ["a"],
			timeout: { clock, ms: 3000 },
			onDone: (value) => expired.push(value),
		});
		expect(dialog.animationDemand().timers).toBe(true);
		expect(frame(dialog.render(40))[2]).toBe(" Pick (3s)");
		clock.now = 1200;
		dialog.checkExpiry();
		expect(frame(dialog.render(40))[2]).toBe(" Pick (2s)");
		clock.now = 3000;
		dialog.checkExpiry();
		dialog.checkExpiry();
		expect(expired).toEqual([undefined]);
		expect(dialog.animationDemand().timers).toBe(false);
	});

	it("ends at once when the signal is already aborted", () => {
		const controller = new AbortController();
		controller.abort();
		const results: (string | undefined)[] = [];
		new SelectDialog(dialogContext(), {
			title: "t",
			options: ["a"],
			signal: controller.signal,
			onDone: (value) => results.push(value),
		});
		expect(results).toEqual([undefined]);
	});

	it("passes the expand key to the host", () => {
		let toggled = 0;
		const dialog = new SelectDialog(dialogContext(), {
			title: "t",
			options: ["a"],
			onDone: () => undefined,
			onToggleToolsExpanded: () => toggled++,
		});
		dialog.handleInput(KEY.ctrlO);
		expect(toggled).toBe(1);
	});

	it("keeps a long option list inside its window", () => {
		const options = Array.from(Array(10_000).keys(), (index) => `option ${index}`);
		const dialog = new SelectDialog(dialogContext(), { title: "t", options, onDone: () => undefined });
		const rows = frame(dialog.render(40));
		expect(rows.filter((row) => row.includes("option"))).toHaveLength(10);
		expect(rows).toContain("  (1/10000)");
	});
});

describe("confirm dialog", () => {
	it("returns true for yes and false for no or dismissal", () => {
		const results: boolean[] = [];
		const ctx = dialogContext();
		const yes = createConfirmDialog(ctx, {
			title: "Delete?",
			message: "This cannot be undone.",
			onDone: (value) => results.push(value),
		});
		expect(frame(yes.render(40)).slice(2, 7)).toEqual([" Delete?", "", " This cannot be undone.", "", " → Yes"]);
		yes.handleInput(KEY.enter);
		const no = createConfirmDialog(ctx, { title: "t", message: "m", onDone: (value) => results.push(value) });
		no.handleInput(KEY.down);
		no.handleInput(KEY.enter);
		createConfirmDialog(ctx, { title: "t", message: "m", onDone: (value) => results.push(value) }).handleInput(
			KEY.escape,
		);
		expect(results).toEqual([true, false, false]);
	});
});

describe("input dialog", () => {
	it("shows the placeholder dim and submits the typed text", () => {
		const ctx = dialogContext();
		const results: (string | undefined)[] = [];
		const dialog = new InputDialog(ctx, {
			title: "Name",
			placeholder: "e.g. demo",
			onDone: (value) => results.push(value),
		});
		const rows = dialog.render(40);
		expect(frame(rows)[4]).toBe(" > e.g. demo");
		expect(rows[4]).toContain(ctx.theme.getFgAnsi("dim"));
		typeText(dialog, "abc");
		dialog.handleInput(KEY.backspace);
		dialog.handleInput(KEY.enter);
		expect(results).toEqual(["ab"]);
	});

	it("starts with the initial value and resolves undefined on cancel", () => {
		const results: (string | undefined)[] = [];
		const dialog = new InputDialog(dialogContext(), {
			title: "Name",
			initialValue: "x",
			onDone: (value) => results.push(value),
		});
		expect(frame(dialog.render(40))[4]).toBe(" > x");
		dialog.handleInput(KEY.escape);
		expect(results).toEqual([undefined]);
	});
});

describe("editor dialog", () => {
	const tui = () => new TuiMainScreen(new TestTerminal());

	it("starts with the prefill and submits with enter", () => {
		const results: (string | undefined)[] = [];
		const dialog = new EditorDialog(tui(), dialogContext(), {
			title: "Edit",
			prefill: "hello",
			onDone: (value) => results.push(value),
		});
		expect(frame(dialog.render(40))).toContain(" hello");
		typeText(dialog, "!");
		dialog.handleInput(KEY.enter);
		expect(results).toEqual(["hello!"]);
	});

	it("takes the text back from the external editor and shows its failure", async () => {
		const answers: ExternalEditResult[] = [
			{ kind: "complete", text: "from editor" },
			{ kind: "failed", message: "no editor" },
		];
		const dialog = new EditorDialog(tui(), dialogContext(), {
			title: "Edit",
			onDone: () => undefined,
			openExternalEditor: async () => answers.shift() ?? { kind: "unchanged" },
		});
		dialog.handleInput(KEY.ctrlG);
		await Promise.resolve();
		await Promise.resolve();
		expect(dialog.getText()).toBe("from editor");
		dialog.handleInput(KEY.ctrlG);
		await Promise.resolve();
		await Promise.resolve();
		expect(frame(dialog.render(40))).toContain(" no editor");
		expect(frame(dialog.render(60)).join("\n")).toContain("ctrl+g external editor");
	});

	it("hands pasted text to the external editor instead of its marker", async () => {
		const pasted = Array.from({ length: 30 }, (...[, index]) => `line ${index}`).join("\n");
		const opened: string[] = [];
		const results: (string | undefined)[] = [];
		const dialog = new EditorDialog(tui(), dialogContext(), {
			title: "Edit",
			onDone: (value) => results.push(value),
			openExternalEditor: async (text) => {
				opened.push(text);
				return { kind: "complete", text: `${text}\nmore` };
			},
		});
		dialog.handleInput(`\x1b[200~${pasted}\x1b[201~`);
		expect(frame(dialog.render(60)).join("\n")).toContain("[paste #1");
		dialog.handleInput(KEY.ctrlG);
		await Promise.resolve();
		await Promise.resolve();
		expect(opened).toEqual([pasted]);
		dialog.handleInput(KEY.enter);
		expect(results).toEqual([`${pasted}\nmore`]);
	});

	it("resolves undefined on cancel", () => {
		const results: (string | undefined)[] = [];
		const dialog = new EditorDialog(tui(), dialogContext(), { title: "Edit", onDone: (value) => results.push(value) });
		dialog.handleInput(KEY.escape);
		expect(results).toEqual([undefined]);
	});
});

describe("width", () => {
	it("fits every row of every extension dialog", () => {
		for (const width of WIDTHS) {
			const ctx = dialogContext();
			const long = "漢字 option with a very long text that wraps ".repeat(3);
			expectExactWidth(
				new SelectDialog(ctx, { title: long, description: long, options: [long], onDone: () => undefined }).render(
					width,
				),
				width,
			);
			expectExactWidth(
				new InputDialog(ctx, { title: long, placeholder: long, onDone: () => undefined }).render(width),
				width,
			);
			expectExactWidth(
				new EditorDialog(new TuiMainScreen(new TestTerminal()), ctx, {
					title: long,
					prefill: long,
					onDone: () => undefined,
				}).render(width),
				width,
			);
		}
	});
});
