import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { prepareInitialMessage, readPipedStdin } from "../../src/cli/initial-message.ts";
import { imageAttachment, resolveAttachments } from "../../src/modes/interactive/attachments.ts";
import { bmp, png, pngWidth } from "../tools/image-fixture.ts";
import { fixture, piped } from "./fixture.ts";

const resize = { resize: true };

it("keeps UTF-8 intact when a multibyte character crosses a chunk boundary", async () => {
	const bytes = Buffer.from("hello €\n");
	expect(await readPipedStdin(Readable.from([bytes.subarray(0, 7), bytes.subarray(7)]))).toBe("hello €\n");
});

it("bounds piped input and surfaces its error and premature close", async () => {
	await expect(readPipedStdin(Readable.from([Buffer.alloc(8 * 1024 * 1024 + 1)]))).rejects.toThrow(
		"Piped stdin exceeds",
	);
	const broken = piped();
	const reading = readPipedStdin(broken);
	broken.destroy(new Error("broken pipe"));
	await expect(reading).rejects.toThrow("Could not read piped stdin: broken pipe");
	const closed = piped();
	const pending = readPipedStdin(closed);
	closed.destroy();
	await expect(pending).rejects.toThrow("Piped stdin closed before EOF");
});

it("separates piped text, text files and the first prompt, while attaching images by content", async () => {
	const { cwd } = await fixture();
	const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
	await Promise.all([
		writeFile(join(cwd, "one.txt"), "one\n"),
		writeFile(join(cwd, "two.txt"), "two"),
		writeFile(join(cwd, "picture"), gif),
	]);
	const result = await prepareInitialMessage(
		{
			messages: ["question", "next"],
			fileArgs: ["one.txt", "picture", "two.txt"],
		},
		cwd,
		"  piped\n",
	);
	expect(result).toEqual({
		initialMessage:
			'  piped\n\n\n<file name="one.txt">\none\n\n</file>\n\n<file name="two.txt">\ntwo\n</file>\n\nquestion',
		initialImages: [{ type: "image", mimeType: "image/gif", data: gif.toString("base64") }],
		messages: ["next"],
	});
	await expect(prepareInitialMessage({ messages: [], fileArgs: ["missing"] }, cwd)).rejects.toThrow(
		"Could not read @missing",
	);
});

it("returns exit status 1 for a piped stream failure without sending a prompt", async () => {
	const { baseArgs, faux, run } = await fixture();
	const stdin = piped();
	const result = run([...baseArgs, "--no-session", "pending"], { stdin });
	stdin.destroy(new Error("input disconnected"));
	expect(await result.done).toBe(1);
	expect(result.stdout.text()).toBe("");
	expect(result.stderr.text()).toContain("Could not read piped stdin: input disconnected");
	expect(faux.state.callCount).toBe(0);
});

it("starts without stdin when an open pipe stays silent beside a prompt", async () => {
	const { baseArgs, faux, run } = await fixture([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
	const silent = piped();
	const result = run([...baseArgs, "--no-session", "-p", "question"], { stdin: silent, stdinWaitMs: 50 });
	expect(await result.done).toBe(0);
	expect(result.stdout.text()).toContain("one");
	expect(result.stderr.text()).toContain("No data on stdin");
	expect(silent.listenerCount("data")).toBe(0);

	// Input that has begun is read to its end, however slow it is.
	const slow = piped();
	const reading = run([...baseArgs, "--no-session", "-p", "question"], { stdin: slow, stdinWaitMs: 50 });
	slow.write("begin ");
	setTimeout(() => slow.end("end"), 300);
	expect(await reading.done).toBe(0);
	expect(reading.stderr.text()).toBe("");
	expect(faux.state.callCount).toBe(2);
});

it("waits for stdin without a limit when it is the whole prompt", async () => {
	const { baseArgs, run } = await fixture([fauxAssistantMessage("answer")]);
	const stdin = piped();
	const result = run([...baseArgs, "--no-session", "-p"], { stdin, stdinWaitMs: 50 });
	setTimeout(() => stdin.end("late prompt"), 300);
	expect(await result.done).toBe(0);
	expect(result.stdout.text()).toContain("answer");
});

it("preserves whitespace-only stdin and its terminal newlines", async () => {
	const { cwd } = await fixture();
	const text = "  \r\n\n\t";
	expect(await prepareInitialMessage({ messages: [], fileArgs: [] }, cwd, text)).toEqual({
		initialMessage: text,
		initialImages: undefined,
		messages: [],
	});
	expect(await prepareInitialMessage({ messages: ["prompt"], fileArgs: [] }, cwd, text)).toMatchObject({
		initialMessage: `${text}\n\nprompt`,
	});
});

it("sends @words that name no file as plain text", async () => {
	const { cwd } = await fixture();
	await mkdir(join(cwd, "test"));
	await writeFile(join(cwd, "one.txt"), "one");
	const { signal } = new AbortController();
	const text = `${"add @dataclass and @types/node to @test ".repeat(9)}@one.txt`;
	expect(await resolveAttachments(text, cwd, resize, signal)).toEqual({
		text: `${text}\n\n<file path="one.txt">\none\n</file>`,
		images: [],
	});
	await expect(resolveAttachments('see @"missing file"', cwd, resize, signal)).rejects.toThrow(
		"Could not read @missing file",
	);
});

it("rejects the same NUL-containing attachment in the CLI and interactive input", async () => {
	const { cwd } = await fixture();
	await writeFile(join(cwd, "binary.txt"), "valid UTF-8\0with a NUL");
	await expect(prepareInitialMessage({ messages: [], fileArgs: ["binary.txt"] }, cwd)).rejects.toThrow(
		"Unsupported binary attachment",
	);
	await expect(resolveAttachments("@binary.txt", cwd, resize, new AbortController().signal)).rejects.toThrow(
		"Unsupported binary attachment",
	);
});

it("resizes and converts attached images like the read tool, in the CLI, by @file and from the clipboard", async () => {
	const { cwd } = await fixture();
	await writeFile(join(cwd, "wide.png"), png(9000, 20));
	await writeFile(join(cwd, "old.bmp"), bmp());
	await writeFile(join(cwd, "broken.png"), png(4, 4).subarray(0, 40));
	const { signal } = new AbortController();
	const shape = (images: readonly { mimeType: string; data: string }[] = []) =>
		images.map(({ mimeType, data }) => [mimeType, pngWidth(data)]);
	const fileArgs = ["wide.png", "old.bmp"];
	const prepared = [
		["image/png", 2000],
		["image/png", 4],
	];
	expect(shape((await prepareInitialMessage({ messages: [], fileArgs }, cwd)).initialImages)).toEqual(prepared);
	expect(shape((await resolveAttachments("@wide.png @old.bmp", cwd, resize, signal)).images)).toEqual(prepared);
	const pasted = await imageAttachment(png(9000, 20), resize, signal);
	expect(shape(pasted && [pasted])).toEqual([["image/png", 2000]]);
	// Without images.autoResize the size stays, but an unsupported format is still converted.
	const unsized = await prepareInitialMessage({ messages: [], fileArgs }, cwd, "", false);
	expect(shape(unsized.initialImages)).toEqual([
		["image/png", 9000],
		["image/png", 4],
	]);
	await expect(resolveAttachments("@broken.png", cwd, resize, signal)).rejects.toThrow("Could not read @broken.png");
});

it("sends an empty @file argument as an empty file", async () => {
	const { cwd } = await fixture();
	await writeFile(join(cwd, "empty.txt"), "");
	const { initialMessage } = await prepareInitialMessage({ messages: ["hi"], fileArgs: ["empty.txt"] }, cwd);
	expect(initialMessage).toBe('<file name="empty.txt">\n\n</file>\n\nhi');
});
