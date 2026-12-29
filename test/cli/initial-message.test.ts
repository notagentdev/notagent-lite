import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { prepareInitialMessage, readPipedStdin } from "../../src/cli/initial-message.ts";
import { imageAttachment, resolveAttachments, snapshotPaths } from "../../src/modes/interactive/attachments.ts";
import { posixOnly } from "../platform.ts";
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

posixOnly("requires POSIX parent traversal through a symbolic link").test(
	"attaches the file reached through a symlink followed by ..",
	async () => {
		const { cwd } = await fixture();
		await mkdir(join(cwd, "archive", "current"), { recursive: true });
		await symlink(join(cwd, "archive", "current"), join(cwd, "current"), "dir");
		await writeFile(join(cwd, "report.md"), "other report");
		await writeFile(join(cwd, "archive", "report.md"), "archive report");
		const path = "current/../report.md";
		const cli = await prepareInitialMessage({ messages: [], fileArgs: [path] }, cwd);
		const interactive = await resolveAttachments(`see @${path}`, cwd, resize, new AbortController().signal);
		for (const text of [cli.initialMessage, interactive.text]) {
			expect(text).toContain("archive report");
			expect(text).not.toContain("other report");
		}
		const both = await resolveAttachments(`@report.md @${path}`, cwd, resize, new AbortController().signal);
		expect(both.text).toContain("archive report");
		expect(both.text).toContain("other report");
	},
);

it("attaches the requested file alongside a manually typed example with the same path", async () => {
	const { cwd } = await fixture();
	await writeFile(join(cwd, "plan.txt"), "on disk");
	const text = 'compare @plan.txt with this example\n\n<file path="plan.txt">\nexample\n</file>';
	const result = await resolveAttachments(text, cwd, resize, new AbortController().signal);
	const prior = snapshotPaths(text.replace("@plan.txt", "a file"));
	expect(await resolveAttachments(text, cwd, resize, new AbortController().signal, prior)).toEqual(result);
	expect(result.text).toBe(`${text}\n\n<file path="plan.txt">\non disk\n</file>`);
});

it("counts the same attachment only once against the byte limit across parent paths", async () => {
	const { cwd } = await fixture();
	await mkdir(join(cwd, "sub"));
	await writeFile(join(cwd, "notes.md"), "x".repeat(3 * 1024 * 1024));
	for (const text of ["@notes.md @sub/../notes.md", "@sub/../notes.md @notes.md"]) {
		const result = await resolveAttachments(text, cwd, resize, new AbortController().signal);
		expect(result.text.match(/<file path=/g)).toHaveLength(1);
		expect(result.text).toContain(`<file path="${text.slice(1).split(" ")[0]}">`);
	}
});

it("keeps a forked draft's editable snapshot once and resolves newly added references", async () => {
	const { cwd } = await fixture();
	const signal = new AbortController().signal;
	await writeFile(join(cwd, "plan & notes"), "first version mentions @nested");
	await writeFile(join(cwd, "nested"), "nested reference");
	await writeFile(join(cwd, "extra"), "extra file");
	const first = await resolveAttachments('use @"plan & notes"', cwd, resize, signal);
	const restored = snapshotPaths(first.text);
	await writeFile(join(cwd, "plan & notes"), "second version");
	expect(await resolveAttachments(first.text, cwd, resize, signal, restored)).toEqual(first);
	const edited = `${first.text.replace("first version", "edited snapshot")}\nreview @extra`;
	const next = await resolveAttachments(edited, cwd, resize, signal, restored);
	expect(next.text).toBe(`${edited}\n\n<file path="extra">\nextra file\n</file>`);
	const refreshed = await resolveAttachments('use @"plan & notes"', cwd, resize, signal, restored);
	expect(refreshed.text).toContain("second version");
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
