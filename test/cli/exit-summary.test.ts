import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { formatExitSummary } from "../../src/cli/exit-summary.ts";
import { getDefaultSessionDir } from "../../src/session/index.ts";
import { RecordingTerminal } from "../modes/interactive/harness.ts";
import { capture, fixture, piped } from "./fixture.ts";

const tokens = { input: 12, output: 7, cacheRead: 5, cacheWrite: 3, total: 27 };

it.each([
	{ reply: true, failed: false },
	{ reply: true, failed: true },
	{ reply: false, failed: false },
])(
	"prints the interactive summary after restoration according to usage and exit status ($reply, $failed)",
	async ({ reply, failed }) => {
		const { agentDir, baseArgs, run } = await fixture(reply ? [fauxAssistantMessage("Virtual reply")] : []);
		await mkdir(agentDir);
		await writeFile(
			join(agentDir, "settings.json"),
			JSON.stringify({
				autoSessionName: false,
				history: { persistence: "none" },
				notifications: { enabled: false },
			}),
		);
		const terminal = new RecordingTerminal();
		if (failed) vi.spyOn(terminal, "drainInput").mockRejectedValueOnce(new Error("Simulated terminal failure"));
		const stdout = capture();
		const writable = stdout.stream.write;
		const writes = vi.spyOn(stdout.stream, "write");
		const stdin = Object.assign(Readable.from([]), { isTTY: true });
		const result = run(
			[
				...baseArgs,
				"--offline",
				"--no-extensions",
				"--session-id",
				"exit-test",
				"--system-prompt",
				"",
				...(reply ? ["Prompt"] : []),
			],
			{
				interactiveTerminal: terminal,
				env: { TERM: "xterm-256color", NO_COLOR: "1" },
				stdin,
				stdout: Object.assign(stdout.stream, { isTTY: true }),
			},
		);
		await vi.waitFor(() => expect(terminal.output).toContain("start"));
		if (reply) await vi.waitFor(() => expect(terminal.output.join("")).toContain("Virtual reply"));
		else await vi.waitFor(() => expect(terminal.output.join("")).toContain("Welcome"));
		if (failed) {
			writes.mockImplementation((...args: Parameters<typeof stdout.stream.write>) => {
				expect(terminal.output.at(-1)).toBe("show");
				return Reflect.apply(writable, stdout.stream, args);
			});
		}
		// Startup paints before the input gate opens. Retry Ctrl-D until it is accepted.
		await vi.waitFor(() => {
			if (!terminal.output.includes("stop")) terminal.key("\x04");
			expect(terminal.output).toContain("stop");
		});
		expect(await result.done).toBe(failed ? 1 : 0);
		if (!reply) expect(stdout.text()).toBe("");
		else {
			const match =
				/^Token usage: total=([\d,]+) input=0 \(\+ ([\d,]+) cache write\) output=4 · To continue this session, run notagent-lite --session exit-test\n$/.exec(
					stdout.text(),
				);
			expect(match).not.toBeNull();
			const count = (value: string | undefined) => Number(value?.replaceAll(",", ""));
			expect(count(match?.[1])).toBe(count(match?.[2]) + 4);
			expect(count(match?.[2])).toBeGreaterThan(0);
		}
	},
);

it.each(["print", "json", "rpc"] as const)("keeps the summary off the %s output channel", async (mode) => {
	const { baseArgs, run } = await fixture([fauxAssistantMessage("Mode reply")]);
	const args = [...baseArgs, "--offline", "--no-extensions"];
	if (mode === "rpc") {
		const stdin = piped();
		const result = run([...args, "--mode", "rpc"], { stdin });
		// EOF drains queued RPC commands. Waiting for a reply first races Windows shell discovery.
		stdin.end(`${JSON.stringify({ id: "prompt", type: "prompt", message: "Prompt" })}\n`);
		expect(await result.done, result.stderr.text()).toBe(0);
		expect(result.stdout.text()).toContain("Mode reply");
		expect(result.stdout.text()).not.toMatch(/Token usage:|To continue this session/);
	} else {
		const result = run([...args, ...(mode === "json" ? ["--mode", "json"] : ["--print"]), "Prompt"]);
		expect(await result.done).toBe(0);
		expect(result.stdout.text()).toContain("Mode reply");
		expect(result.stdout.text()).not.toMatch(/Token usage:|To continue this session/);
	}
});

it("applies color only to the command and prints just usage for an in-memory session", async () => {
	const { cwd, agentDir } = await fixture();
	const stats = {
		sessionId: "session-1",
		sessionFile: join(getDefaultSessionDir(cwd, agentDir), "file.jsonl"),
		tokens,
	};
	const format = { cwd, agentDir, color: true };
	expect(formatExitSummary(stats, format)).toContain("\x1b[36mnotagent-lite --session session-1\x1b[39m");
	expect(formatExitSummary({ ...stats, sessionFile: undefined }, format)).toBe(
		"Token usage: total=27 input=12 (+ 5 cached) (+ 3 cache write) output=7",
	);
});

it.each([
	["darwin", "a'b", "'a'\\''b'"],
	["win32", "a'b", "'a''b'"],
] as const)("quotes imported session IDs for %s shells", async (platform, sessionId, literal) => {
	const { cwd, agentDir } = await fixture();
	const sessionFile = join(getDefaultSessionDir(cwd, agentDir), "chat.jsonl");
	expect(formatExitSummary({ sessionId, sessionFile, tokens }, { cwd, agentDir, platform, color: false })).toContain(
		`notagent-lite --session ${literal}`,
	);
});
