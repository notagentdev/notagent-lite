import { createHash } from "node:crypto";
import { appendFile, cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { check, node } from "./check.ts";
import { materialize, tasks } from "./fixtures.ts";
import { addUsage, emptyUsage, entryUsage, journals } from "./usage.ts";

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: { experimental: { type: "string" } },
});
const [label, build, id, replica, output, providerArg, modelArg] = positionals;
if (
	!label ||
	!build ||
	!id ||
	!Object.hasOwn(tasks, id) ||
	!replica ||
	!output ||
	!providerArg !== !modelArg ||
	positionals.length > 7
)
	throw new Error(
		"Expected LABEL CLI_PATH TASK REPLICA RESULTS.jsonl [PROVIDER MODEL] [--experimental <name,name,...>]",
	);
const provider = providerArg ?? "openai-codex";
const model = modelArg ?? "gpt-6.2-sol";
const task = tasks[id];
if (!task) throw new Error("Missing task");
const cli = resolve(build);
const root = await mkdtemp(fileURLToPath(new URL("./.run-", import.meta.url)));
try {
	const pristine = join(root, "fixture"),
		cwd = join(root, "repo"),
		sessions = join(root, "sessions"),
		temp = join(root, "temp");
	await materialize(task, pristine);
	await cp(pristine, cwd, { recursive: true });
	await mkdir(sessions);
	await mkdir(temp);
	const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp, GIT_CEILING_DIRECTORIES: root };
	for (const key of ["HERDR_ENV", "HERDR_SOCKET_PATH", "HERDR_PANE_ID"] as const) delete env[key];
	const exit = await node(
		[
			cli,
			"-p",
			task.prompt,
			"--approve",
			"--session-dir",
			sessions,
			"--provider",
			provider,
			"--model",
			model,
			...(values.experimental === undefined ? [] : ["--experimental", values.experimental]),
		],
		cwd,
		env,
		60 * 60 * 1000,
	);
	const total = emptyUsage(),
		models = new Set<string>(),
		thinking = new Set<string>();
	let assistantRequests = 0,
		missingUsage = 0,
		failures = 0,
		terminal = "";
	for await (const tree of journals(sessions)) {
		for (const entry of tree.getEntries()) {
			const usage = entryUsage(entry);
			if (usage) addUsage(total, usage);
			if (entry.type === "usage") models.add(`${entry.provider}/${entry.model}`);
			if (entry.type === "thinking_level_change") thinking.add(entry.thinkingLevel);
			if (entry.type === "message" && entry.message.role === "assistant") {
				const m = entry.message;
				assistantRequests++;
				if (!usage || usage.totalTokens === 0) missingUsage++;
				if (m.stopReason === "error" || m.stopReason === "aborted") failures++;
				models.add(`${m.provider}/${m.model}`);
				if (m.thinkingLevel) thinking.add(m.thinkingLevel);
				terminal = m.stopReason;
			}
		}
	}
	const passed = await check(task, cwd, root, env);
	const measured =
		exit === 0 &&
		assistantRequests > 0 &&
		missingUsage === 0 &&
		terminal === "stop" &&
		models.size === 1 &&
		models.has(`${provider}/${model}`);
	const result = {
		label,
		experimental: values.experimental,
		cli,
		task: id,
		replica,
		fixture: createHash("sha256").update(JSON.stringify(task)).digest("hex"),
		exit,
		passed,
		measured,
		failures,
		missingUsage,
		terminal,
		models: [...models],
		thinking: [...thinking].sort(),
		...total,
	};
	await appendFile(resolve(output), `${JSON.stringify(result)}\n`);
	console.log(JSON.stringify(result));
	if (!measured) process.exitCode = 1;
} finally {
	await rm(root, { recursive: true, force: true });
}
