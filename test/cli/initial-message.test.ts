import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { prepareInitialMessage, readPipedStdin } from "../../src/cli/initial-message.ts";
import { resolveAttachments } from "../../src/modes/interactive/attachments.ts";
import { fixture, piped } from "./fixture.ts";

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

it("rejects the same NUL-containing attachment in the CLI and interactive input", async () => {
	const { cwd } = await fixture();
	await writeFile(join(cwd, "binary.txt"), "valid UTF-8\0with a NUL");
	await expect(prepareInitialMessage({ messages: [], fileArgs: ["binary.txt"] }, cwd)).rejects.toThrow(
		"Unsupported binary attachment",
	);
	await expect(resolveAttachments("@binary.txt", cwd, new AbortController().signal)).rejects.toThrow(
		"Unsupported binary attachment",
	);
});
