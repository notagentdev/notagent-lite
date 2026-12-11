import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fauxAssistantMessage, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { SessionManager } from "../../src/session/index.ts";
import { fixture } from "../cli/fixture.ts";

describe("print mode through main", () => {
	it.each([
		{ reason: "stop", code: 0, text: "reply\n" },
		{ reason: "error", code: 1, text: "" },
		{ reason: "aborted", code: 1, text: "" },
		{ reason: "length", code: 1, text: "reply\n" },
	] as const)("returns $code for an assistant response ending in $reason", async ({ reason, code, text }) => {
		const { baseArgs, run } = await fixture([fauxAssistantMessage("reply", { stopReason: reason })]);
		const result = run(["-p", ...baseArgs, "--no-session", "prompt"]);
		expect(await result.done).toBe(code);
		expect(result.stdout.text()).toBe(text);
		if (code === 0) expect(result.stderr.text()).toBe("");
		else expect(result.stderr.text()).toMatch(/error|aborted|truncated/i);
	});

	it("joins piped input to the first positional message and prints only the final assistant reply", async () => {
		const prompts: string[] = [];
		function answer(context: TranscriptContext) {
			const message = context.messages.findLast(({ role }) => role === "user");
			if (message?.role !== "user") throw new Error("Expected a user message");
			prompts.push(
				typeof message.content === "string"
					? message.content
					: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""),
			);
			return fauxAssistantMessage(`reply ${prompts.length}`);
		}
		const { baseArgs, run } = await fixture([answer, answer]);
		const result = run([...baseArgs, "--no-session", "first", "second"], { stdin: Readable.from(["stdin\n"]) });
		expect(await result.done).toBe(0);
		expect(prompts).toEqual(["stdin\n\n\nfirst", "second"]);
		expect(result.stdout.text()).toBe("reply 2\n");
	});

	it("surfaces a rejected prompt as a run failure", async () => {
		const { baseArgs, run } = await fixture();
		const result = run([...baseArgs, "--no-session", "/reject"], {
			extensionFactories: [
				(pi) => {
					pi.registerCommand("reject", {
						handler: async () => {
							throw new Error("command failed");
						},
					});
				},
			],
		});
		expect(await result.done).toBe(1);
		expect(result.stderr.text()).toContain("command failed");
		expect(result.stdout.text()).toBe("");
	});

	it("continues the most recent journal and resumes an older journal by path or ID", async () => {
		const { baseArgs, cwd, run } = await fixture(Array.from({ length: 5 }, () => fauxAssistantMessage("saved")));
		const directory = join(cwd, "sessions");
		async function prompt(args: string[]) {
			const result = run([...baseArgs, "--session-dir", directory, ...args]);
			expect(await result.done).toBe(0);
		}
		const users = async (path: string) => {
			const entries = await SessionManager.preview(path);
			return entries?.flatMap((entry) => {
				if (entry.type !== "message" || entry.message.role !== "user") return [];
				return typeof entry.message.content === "string"
					? [entry.message.content]
					: entry.message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
			});
		};
		await prompt(["older"]);
		const [older] = await readdir(directory);
		if (!older) throw new Error("Missing first session");
		const olderPath = join(directory, older);
		const olderHeader = (await SessionManager.preview(olderPath))?.[0];
		if (olderHeader?.type !== "session") throw new Error("Missing first session header");
		await prompt(["newer"]);
		const newer = (await readdir(directory)).find((name) => name !== older);
		if (!newer) throw new Error("Missing second session");
		await prompt(["--continue", "continues latest"]);
		await prompt(["--session", olderPath, "by path"]);
		await prompt(["--session", olderHeader.id.slice(0, 12), "by id"]);
		expect(await users(olderPath)).toEqual(["older", "by path", "by id"]);
		expect(await users(join(directory, newer))).toEqual(["newer", "continues latest"]);
		expect((await readdir(directory)).sort()).toEqual([older, newer].sort());
	});

	it("creates a fork with a parent without modifying the source session", async () => {
		const { cwd, baseArgs, run } = await fixture([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		const root = join(cwd, "sessions");
		expect(await run([...baseArgs, "--session-dir", root, "original"]).done).toBe(0);
		const [source] = await readdir(root);
		if (!source) throw new Error("Missing source journal");
		const sourcePath = join(root, source);
		const original = await SessionManager.preview(sourcePath);
		expect(await run([...baseArgs, "--session-dir", root, "--fork", sourcePath, "forked"]).done).toBe(0);
		const name = (await readdir(root)).find((name) => name !== source);
		if (!name) throw new Error("Missing fork");
		expect((await SessionManager.preview(join(root, name)))?.[0]).toMatchObject({ parentSession: sourcePath });
		expect(await SessionManager.preview(sourcePath)).toEqual(original);
	});

	it("leaves the session directory empty when --no-session is set", async () => {
		const { baseArgs, cwd, run } = await fixture([fauxAssistantMessage("ephemeral")]);
		const directory = join(cwd, "sessions");
		await mkdir(directory);
		const result = run([...baseArgs, "--session-dir", directory, "--no-session", "ephemeral"]);
		expect(await result.done).toBe(0);
		expect(await readdir(directory)).toEqual([]);
	});

	it("loads project extensions only after a stored decision or an explicit --trust", async () => {
		const { baseArgs, cwd, agentDir, run } = await fixture(
			Array.from({ length: 3 }, () => fauxAssistantMessage("result")),
		);
		const extensions = join(cwd, ".notagent-lite", "extensions");
		await mkdir(extensions, { recursive: true });
		await writeFile(join(extensions, "test.ts"), 'export default () => console.log("project extension loaded");');
		const args = [...baseArgs, "--no-session", "prompt"];
		const undecided = run(args);
		expect(await undecided.done).toBe(0);
		expect(undecided.stderr.text()).not.toContain("project extension loaded");
		const trusted = run([...args, "--trust"]);
		expect(await trusted.done).toBe(0);
		expect(trusted.stderr.text()).toContain("project extension loaded");
		await mkdir(agentDir, { recursive: true });
		const { TrustStore } = await import("../../src/config/index.ts");
		await new TrustStore(agentDir).setProjectTrust(cwd, true);
		const stored = run(args);
		expect(await stored.done).toBe(0);
		expect(stored.stderr.text()).toContain("project extension loaded");
	});

	it("selects only the explicit provider catalog and skips unrelated ambient credentials", async () => {
		const { faux, baseArgs, run } = await fixture([fauxAssistantMessage("direct")]);
		let otherCatalogs = 0;
		const checkedEnv: string[] = [];
		const result = run([...baseArgs, "--no-session", "prompt"], {
			modelOptions: {
				authContext: {
					async env(name) {
						checkedEnv.push(name);
						return name === "UNNEEDED_API_KEY" ? "ambient" : undefined;
					},
					async fileExists() {
						return false;
					},
				},
				providerFactories: {
					[faux.provider.id]: () => faux.provider,
					unneeded: () => {
						otherCatalogs++;
						return faux.provider;
					},
				},
			},
		});
		expect(await result.done).toBe(0);
		expect(otherCatalogs).toBe(0);
		expect(checkedEnv).not.toContain("UNNEEDED_API_KEY");
	});
});

it("restores the selected model on continuation and lets an explicit selection take precedence", async () => {
	const calls: string[] = [];
	const answer: Exclude<import("@earendil-works/pi-ai").FauxResponseStep, { role: "assistant" }> = (
		...[, , , model]
	) => {
		calls.push(model.id);
		return fauxAssistantMessage("reply");
	};
	const { run } = await fixture([answer, answer, answer], [{ id: "first" }, { id: "second" }]);
	expect(await run(["--provider", "cli-test", "--model", "second", "start"]).done).toBe(0);
	expect(await run(["--continue", "restored"]).done).toBe(0);
	expect(await run(["--continue", "--provider", "cli-test", "--model", "first", "override"]).done).toBe(0);
	expect(calls).toEqual(["second", "second", "first"]);
});

it("enables only the requested tool defaults and keeps extension tools with --no-builtin-tools", async () => {
	const available: string[][] = [];
	const answer = (context: TranscriptContext) => {
		available.push(getCurrentTools(context.messages).map(({ name }) => name));
		return fauxAssistantMessage("reply");
	};
	const { baseArgs, run } = await fixture([answer, answer, answer]);
	const options = {
		extensionFactories: [
			(pi: import("../../src/extensions/index.ts").ExtensionAPI) => {
				pi.registerTool({
					name: "sample",
					label: "Sample",
					description: "Sample extension tool",
					parameters: { type: "object" },
					execute: async () => ({ content: [{ type: "text", text: "sample" }], details: null }),
				});
			},
		],
	};
	for (const flags of [["--no-tools"], ["--no-builtin-tools"], ["--tools", "read"]]) {
		const result = run([...baseArgs, "--no-session", ...flags, "prompt"], options);
		expect(await result.done).toBe(0);
	}
	expect(available).toEqual([[], ["sample", "get_goal", "create_goal", "update_goal", "report_problem"], ["read"]]);
});

it("finds session IDs from another project under the configured agent directory", async () => {
	const { cwd, agentDir, baseArgs, run } = await fixture([fauxAssistantMessage("start"), fauxAssistantMessage("end")]);
	const other = join(cwd, "other");
	await mkdir(other);
	const start = run([...baseArgs, "--mode=json", "from other"], { cwd: other });
	expect(await start.done).toBe(0);
	const [header] = start.stdout.text().split("\n");
	if (!header) throw new Error("Missing header");
	const { id }: { id: string } = JSON.parse(header);
	const resume = run(["--session", id, "--mode=json", "resume"], { agentDir });
	expect(await resume.done).toBe(0);
	expect(resume.stdout.text().split("\n")[0]).toBe(header);
});

it("keeps a failed print batch nonzero after a later prompt succeeds", async () => {
	const { baseArgs, run } = await fixture([
		fauxAssistantMessage("partial", { stopReason: "length" }),
		fauxAssistantMessage("complete"),
	]);
	const result = run([...baseArgs, "--no-session", "first", "second"]);
	expect(await result.done).toBe(1);
	expect(result.stdout.text()).toBe("complete\n");
	expect(result.stderr.text()).toContain("truncated");
});
