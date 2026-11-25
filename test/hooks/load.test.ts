import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, expect, test } from "vitest";
import { HOOK_EVENTS, HookDispatcher, loadHooks } from "../../src/hooks/index.ts";
import { backend, command, workspace } from "./helpers.ts";

const cwd = workspace();
const agentDir = () => join(cwd(), "agent");
const user = () => join(agentDir(), "hooks.json");
const project = () => join(cwd(), ".notagent-lite", "hooks.json");
const load = (projectTrusted = true) => loadHooks({ cwd: cwd(), agentDir: agentDir(), projectTrusted });
const valid = { event: "PreToolUse", command: " first " };

beforeEach(async () => {
	await mkdir(agentDir());
	await mkdir(join(cwd(), ".notagent-lite"));
});

test("Loads both file shapes in user-before-project order and reports cross-scope duplicates", async () => {
	await writeFile(user(), JSON.stringify([valid, { ...valid, matcher: " read, write ", timeout_ms: 1 }]));
	await writeFile(
		project(),
		JSON.stringify({
			ignored: true,
			hooks: [
				{ ...valid, timeout_ms: 30_000 },
				{
					...valid,
					command: "last",
					timeout_ms: 300_000,
				},
			],
		}),
	);
	const { hooks, diagnostics } = await load();
	expect(hooks.map(({ command, matcher, timeout_ms, source }) => [command, matcher, timeout_ms, source])).toEqual([
		["first", undefined, 30_000, user()],
		["first", "read, write", 1, user()],
		["first", undefined, 30_000, project()],
		["last", undefined, 300_000, project()],
	]);
	expect(diagnostics).toEqual([
		{
			level: "warning",
			source: project(),
			message: `Hook declaration in ${project()}: duplicate hook for PreToolUse also declared in ${user()}; both declarations will run`,
		},
	]);
});

test("Skips untrusted project files entirely, including their diagnostics", async () => {
	await writeFile(user(), JSON.stringify([valid]));
	await writeFile(project(), "{");
	expect(await load(false)).toMatchObject({ hooks: [{ source: user() }], diagnostics: [] });
	expect((await load()).diagnostics).toEqual([
		expect.objectContaining({ source: project(), message: expect.stringContaining("invalid JSON") }),
	]);
});

test("Runs trusted project hooks after the user hooks in the loaded workspace", async () => {
	const declaration = (name: string) => ({
		event: "SessionStart",
		command: command(`require('node:fs').appendFileSync('order', '${name}');`),
	});
	await writeFile(user(), JSON.stringify([declaration("user")]));
	await writeFile(project(), JSON.stringify([declaration("project")]));
	for (const projectTrusted of [false, true]) {
		const { hooks } = await load(projectTrusted);
		const dispatch = new HookDispatcher({ hooks, backend, cwd: cwd() });
		expect(await dispatch.dispatch({ event: "SessionStart", source: "new" })).toEqual({
			status: "completed",
			diagnostics: [],
		});
	}
	expect(await readFile(join(cwd(), "order"), "utf8")).toBe("useruserproject");
});

test("Accepts each core event and preserves its exact spelling", async () => {
	await writeFile(user(), JSON.stringify(HOOK_EVENTS.map((event) => ({ event, command: "run" }))));
	const { hooks, diagnostics } = await load();
	expect(hooks.map((hook) => hook.event)).toEqual(HOOK_EVENTS);
	expect(diagnostics).toEqual([]);
});

test.each([
	[null, "must be an object"],
	[[valid], "must be an object"],
	[{ ...valid, z: 1, a: 1 }, "unknown field(s): a, z"],
	[{ ...valid, timeout: 2 }, 'field "timeout" is not supported; use "timeout_ms"'],
	[{ command: "ok" }, "unknown event"],
	[{ ...valid, event: 3 }, "unknown event"],
	[{ ...valid, event: "preToolUse" }, "Valid events:"],
	[{ ...valid, event: "PreToolUse " }, "Valid events:"],
	[{ ...valid, event: "TaskStarted" }, "Valid events:"],
	[{ ...valid, event: "PermissionRequest" }, "Valid events:"],
	[{ event: "PreToolUse" }, "has no command"],
	[{ ...valid, command: 14 }, "has no command"],
	[{ ...valid, command: " \t" }, "has no command"],
	[{ ...valid, matcher: " , , " }, "has an empty matcher"],
	[{ ...valid, matcher: " " }, "has an empty matcher"],
	[{ ...valid, matcher: null }, "has an empty matcher"],
	[{ ...valid, matcher: 5 }, "has an empty matcher"],
	[{ ...valid, event: "Stop", matcher: "*" }, "only tool events carry a tool name"],
	[{ ...valid, timeout_ms: null }, "invalid timeout_ms"],
	[{ ...valid, timeout_ms: true }, "invalid timeout_ms"],
	[{ ...valid, timeout_ms: "5000" }, "invalid timeout_ms"],
	[{ ...valid, timeout_ms: -2 }, "invalid timeout_ms"],
	[{ ...valid, timeout_ms: 1.5 }, "invalid timeout_ms"],
	[{ ...valid, timeout_ms: 0 }, "expected an integer from 1 through 300000"],
	[{ ...valid, timeout_ms: 300_001 }, "expected an integer from 1 through 300000"],
])("Rejects invalid declaration %j and keeps its valid sibling", async (invalid, detail) => {
	await writeFile(user(), JSON.stringify([invalid, valid]));
	const { hooks, diagnostics } = await load();
	expect(hooks.map((hook) => hook.command)).toEqual(["first"]);
	expect(diagnostics).toEqual([expect.objectContaining({ message: expect.stringContaining(detail) })]);
});

test("Rejects fractional and exponent notation even if the number rounds to an integer", async () => {
	await writeFile(
		user(),
		'[{"event":"PreToolUse","command":"run","timeout_ms":1.0},{"event":"PreToolUse","command":"run","timeout_ms":1e0}]',
	);
	const { hooks, diagnostics } = await load();
	expect(hooks).toEqual([]);
	expect(diagnostics).toHaveLength(2);
});

test("Skips absent files and reports invalid top-level shapes, invalid UTF-8, and read failures", async () => {
	expect(await load()).toEqual({ hooks: [], diagnostics: [] });
	await writeFile(user(), '{"hooks":null}');
	await mkdir(project());
	expect((await load()).diagnostics).toEqual([
		expect.objectContaining({ message: expect.stringContaining("expected an array") }),
		expect.objectContaining({ message: expect.stringContaining("cannot read") }),
	]);
	await writeFile(user(), Buffer.from([0xff]));
	expect((await load(false)).diagnostics).toEqual([
		expect.objectContaining({ message: expect.stringContaining("cannot read") }),
	]);
});
