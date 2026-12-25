import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Context, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { fixture } from "./fixture.ts";

/** Runs node without a shell, so the same hook works on every platform. */
function command(body: string) {
	const source = `let text="";process.stdin.on("data",(part)=>text+=part).on("end",()=>{const input=JSON.parse(text);require("node:fs").appendFileSync(input.cwd+"/hooks.log",input.hook_event_name+":"+(input.trigger??input.source??"")+"\\n");${body}})`;
	return { type: "command", command: process.execPath, args: ["-e", source] };
}

const answer = (event: string, fields: object) =>
	`process.stdout.write(${JSON.stringify(JSON.stringify({ hookSpecificOutput: { hookEventName: event, ...fields } }))});`;

async function prepared(responses: Parameters<typeof fixture>[0], hooks: Record<string, object>) {
	const f = await fixture(responses);
	await mkdir(f.agentDir, { recursive: true });
	const groups = Object.entries(hooks).map(([event, handler]) => [event, [{ hooks: [handler] }]]);
	await writeFile(join(f.agentDir, "hooks.json"), JSON.stringify({ hooks: Object.fromEntries(groups) }));
	return {
		...f,
		log: async () => (await readFile(join(f.cwd, "hooks.log"), "utf8").catch(() => "")).trim().split("\n"),
	};
}

const userTexts = ({ messages }: Context) =>
	messages.flatMap(({ role, content }) => (role === "user" ? [JSON.stringify(content)] : []));

it("runs a prompt from SessionStart before the prompt of the command line and shows replaced text", async () => {
	const seen: string[][] = [];
	const respond = (text: string) => (context: Context) => {
		seen.push(userTexts(context));
		return fauxAssistantMessage(text);
	};
	const f = await prepared([respond("first"), respond("second")], {
		SessionStart: command(answer("SessionStart", { initialUserMessage: "from the hook" })),
		MessageDisplay: command(answer("MessageDisplay", { displayContent: "shown instead" })),
	});
	const run = f.run([...f.baseArgs, "-p", "from the shell"]);
	expect(await run.done, run.stderr.text()).toBe(0);
	expect(run.stdout.text()).toBe("shown instead\n");
	expect(seen).toHaveLength(2);
	expect(seen[0]?.join()).toContain("from the hook");
	expect(seen[1]?.at(-1)).toContain("from the shell");
});

it("runs only the Setup and SessionStart hooks with --init-only and prints nothing", async () => {
	const f = await prepared([], { Setup: command(""), SessionStart: command("") });
	const run = f.run(["--init-only"]);
	expect(await run.done, run.stderr.text()).toBe(0);
	expect(run.stdout.text()).toBe("");
	expect(await f.log()).toEqual(["Setup:init", "SessionStart:startup"]);
	expect(f.faux.state.callCount).toBe(0);
});

it("runs Setup for maintenance before a print run and not without the option", async () => {
	const f = await prepared([fauxAssistantMessage("ok"), fauxAssistantMessage("ok")], { Setup: command("") });
	expect(await f.run([...f.baseArgs, "-p", "--maintenance", "go"]).done).toBe(0);
	expect(await f.run([...f.baseArgs, "-p", "go"]).done).toBe(0);
	expect(await f.log()).toEqual(["Setup:maintenance"]);
});

it("reads the hooks of Claude Code only when the settings ask for them", async () => {
	const f = await prepared([fauxAssistantMessage("ok"), fauxAssistantMessage("ok")], {});
	await mkdir(join(f.cwd, ".claude"));
	await writeFile(
		join(f.cwd, ".claude", "settings.json"),
		JSON.stringify({ hooks: { SessionStart: [{ hooks: [command("")] }] } }),
	);
	expect(await f.run([...f.baseArgs, "--trust", "-p", "go"]).done).toBe(0);
	expect(await f.log()).toEqual([""]);
	await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ claudeHooks: { project: true } }));
	expect(await f.run([...f.baseArgs, "--trust", "-p", "go"]).done).toBe(0);
	expect(await f.log()).toEqual(["SessionStart:startup"]);
});
