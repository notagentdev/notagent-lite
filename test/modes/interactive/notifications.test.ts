import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { notificationSequence, scrollbackRowBudget } from "../../../src/modes/interactive/notifications.ts";
import { deferred, fixture } from "../../core/fixture.ts";
import { start } from "./harness.ts";

let cleanup: (() => Promise<unknown>) | undefined;
afterEach(async () => {
	await cleanup?.();
	cleanup = undefined;
	vi.restoreAllMocks();
});

async function open(runtime: Parameters<typeof start>[0], tuiMode: "regular" | "fullscreen" = "regular") {
	const stop = new AbortController();
	const ui = await start(runtime, {
		signal: stop.signal,
		testNotifications: true,
		tuiMode,
		env: { TERM_PROGRAM: "Ghostty" },
	});
	cleanup = async () => {
		stop.abort();
		await ui.closed;
	};
	return { ...ui, sent: () => ui.terminal.output.filter((write) => write.startsWith("\x1b]9;")) };
}

it.each(["regular", "fullscreen"] as const)(
	"consumes focus events and sends one completion while unfocused in %s mode",
	async (mode) => {
		const { runtime, faux } = await fixture([
			fauxAssistantMessage("Focused reply"),
			fauxAssistantMessage("Unfocused\nreply"),
		]);
		const ui = await open(runtime, mode);
		expect(ui.terminal.output.filter((write) => write === "\x1b[?1004h")).toHaveLength(1);
		ui.terminal.enter("First");
		await ui.see("Focused reply");
		await runtime.waitForIdle();
		expect(ui.sent()).toEqual([]);
		ui.terminal.key("\x1b[O");
		expect(runtime.extensionRunner.getUIContext().getEditorText()).toBe("");
		ui.terminal.enter("Second");
		await vi.waitFor(() => expect(ui.sent()).toEqual(["\x1b]9;Unfocused reply\x07"]));
		ui.terminal.key("\x1b[I");
		expect(runtime.extensionRunner.getUIContext().getEditorText()).toBe("");
		expect(faux.state.callCount).toBe(2);
		await ui.quit();
		expect(ui.terminal.output.filter((write) => write === "\x1b[?1004l")).toHaveLength(1);
	},
);

it("sends a single notification for a question opened during a run and another on completion", async () => {
	let answer: boolean | undefined;
	const { runtime } = await fixture(
		[fauxAssistantMessage(fauxToolCall("read", { path: "example.txt" })), fauxAssistantMessage("Question handled")],
		{
			settings: { notifications: { condition: "always" } },
			extensions: [
				(pi) => {
					pi.on("tool_call", async (event, { ui }) => {
						answer = await ui.confirm("Continue with the read?", "Confirm the example read");
						return { block: true };
					});
				},
			],
		},
	);
	const ui = await open(runtime);
	ui.terminal.enter("Ask during the run");
	await ui.see("Continue with the read?");
	expect(ui.sent()).toEqual(["\x1b]9;Approval requested: Continue with the read?\x07"]);
	ui.terminal.key("\r");
	await vi.waitFor(() =>
		expect(ui.sent()).toEqual([
			"\x1b]9;Approval requested: Continue with the read?\x07",
			"\x1b]9;Question handled\x07",
		]),
	);
	expect(answer).toBe(true);
	await ui.quit();
});

it.each(["aborted", "disabled"] as const)("keeps the terminal silent when a run is %s", async (mode) => {
	const release = deferred();
	const entered = deferred();
	let runSignal: AbortSignal | undefined;
	const { runtime } = await fixture(
		[
			async (context, options) => {
				expect(context.messages.some(({ role }) => role === "user")).toBe(true);
				runSignal = options?.signal;
				entered.resolve();
				await release.promise;
				return fauxAssistantMessage("Final reply");
			},
		],
		{ settings: { notifications: { enabled: mode !== "disabled" } } },
	);
	const ui = await open(runtime);
	try {
		ui.terminal.key("\x1b[O");
		ui.terminal.enter("Start");
		await entered.promise;
		if (mode === "aborted") {
			ui.terminal.key("\x1b");
			await vi.waitFor(() => expect(runSignal?.aborted).toBe(true));
		}
	} finally {
		release.resolve();
	}
	await runtime.waitForIdle();
	expect(ui.sent()).toEqual([]);
	await ui.quit();
});

it.skipIf(process.platform === "win32")(
	"turns off focus reporting before suspend and re-enables it on resume",
	async () => {
		const { runtime } = await fixture();
		const ui = await open(runtime, "fullscreen");
		const kill = process.kill.bind(process);
		const stopped = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
			if (pid === process.pid && signal === "SIGSTOP") {
				expect(ui.terminal.output).toContain("\x1b[?1004l");
				expect(ui.terminal.output.at(-1)).toBe("show");
				return true;
			}
			return kill(pid, signal);
		});
		ui.terminal.key("\x1a");
		await vi.waitFor(() => {
			expect(stopped).toHaveBeenCalledWith(process.pid, "SIGSTOP");
			expect(ui.terminal.output.filter((output) => output === "\x1b[?1004h")).toHaveLength(2);
		});
		await ui.quit();
	},
);

it("formats each method and selects OSC 9 for the supported terminal families", () => {
	const sanitized = "Line two;three";
	const text = "Line\n\x07two;three\u009c";
	expect(notificationSequence("bel", text, {})).toBe("\x07");
	expect(notificationSequence("auto", text, { TERM_PROGRAM: "Apple_Terminal" })).toBe("\x07");
	expect(notificationSequence("osc9", text, {})).toBe(`\x1b]9;${sanitized}\x07`);
	expect(notificationSequence("osc777", text, {})).toBe("\x1b]777;notify;notagent-lite;Line two；three\x1b\\");
	for (const program of ["Ghostty", "iTerm.app", "kitty", "WarpTerminal", "WezTerm"])
		expect(notificationSequence("auto", text, { TERM_PROGRAM: program })).toBe(`\x1b]9;${sanitized}\x07`);
	expect(notificationSequence("auto", text, { TMUX: "socket", TERM: "xterm-kitty" })).toBe(
		`\x1bPtmux;\x1b\x1b]9;${sanitized}\x07\x1b\\`,
	);
	const prefix = "a".repeat(252);
	expect(notificationSequence("osc9", `${prefix}🙂more`, { TERM_PROGRAM: "Ghostty" })).toBe(`\x1b]9;${prefix}…\x07`);
});

it.each([
	[{ TERM_PROGRAM: "vscode", WT_SESSION: "windows" }, undefined, 1000],
	[{ WT_SESSION: "windows" }, undefined, 9001],
	[{ TERM_PROGRAM: "Windows Terminal" }, undefined, 9001],
	[{ TERM_PROGRAM: "WezTerm" }, undefined, 3500],
	[{ TERM_PROGRAM: "tmux", WEZTERM_VERSION: "1" }, undefined, 3500],
	[{ TERM: "alacritty" }, undefined, 10000],
	[{ ALACRITTY_SOCKET: "/tmp/alacritty" }, undefined, 10000],
	[{ TERM_PROGRAM: "Ghostty" }, undefined, 1000],
	[{}, undefined, 1000],
	[{ TERM: "xterm-256color", TMUX: "1" }, undefined, 1000],
	[{ TERM_PROGRAM: "vscode" }, 42, 42],
	[{ TERM_PROGRAM: "vscode" }, 0, 0],
] satisfies [NodeJS.ProcessEnv, number | undefined, number][])(
	"resolves the regular scrollback budget for %j with override %s",
	(env, configured, expected) => {
		expect(scrollbackRowBudget(configured, env)).toBe(expected);
	},
);

it("prefers the VS Code host probe over the terminal identity, unless the user set a budget", () => {
	const env = { WT_SESSION: "windows" };
	expect(scrollbackRowBudget(undefined, env, true)).toBe(1000);
	expect(scrollbackRowBudget(42, env, true)).toBe(42);
	expect(scrollbackRowBudget(0, env, true)).toBe(0);
});
