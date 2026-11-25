import { readdir, readFile } from "node:fs/promises";
import { parseAst } from "rolldown/parseAst";
import { expect, it } from "vitest";

const policies = {
	"boundary.ts": ["dispatchBoundary:policy", "extensions.emitBoundary:forwarded"],
	"compaction-control.ts": ["extensions.emit:policy"],
	"generation.ts": ["extensions.emit:detached", "extensions.emitMessageEnd:policy"],
	"input.ts": [
		"command.command.handler:policy",
		"extensions.emitBeforeAgentStart:policy",
		"extensions.emitInput:policy",
	],
	"request.ts": ["runner.emitBeforeProviderHeaders:policy", "runner.emitBeforeProviderRequest:policy"],
	"resources.ts": ["extensions.emitResourcesDiscover:policy"],
	"run-host.ts": ["dispatchBoundary:detached", "extensions.emitContext:policy"],
	"runtime.ts": ["extensions.emit:policy", "extensions.emit:policy"],
	"session-ops.ts": [
		"extensions.emit:policy",
		"extensions.emit:policy",
		"extensions.emit:policy",
		"extensions.emit:policy",
		"setup:policy",
	],
	"tool-execution.ts": ["extensions.emitToolCall:policy", "extensions.emitToolResult:policy"],
	"user-shell.ts": ["extensions.emitUserBash:policy"],
};

function name(node: unknown): string {
	if (typeof node !== "object" || !node) return "";
	if ("name" in node && typeof node.name === "string") return node.name;
	if ("object" in node && "property" in node) return `${name(node.object)}.${name(node.property)}`;
	return "";
}

function* dispatches(node: unknown, ancestors: readonly string[] = []): Generator<string> {
	if (typeof node !== "object" || !node) return;
	let parents = ancestors;
	if ("type" in node && node.type === "CallExpression" && "callee" in node) {
		const callee = name(node.callee);
		const dispatch =
			/(?:^|\.)((?:extensions|runner)\.emit(?!Error\b)\w*|command\.command\.handler|dispatchBoundary|setup)$/.exec(
				callee,
			)?.[1];
		if (dispatch) {
			const scope = ancestors.includes("awaitPolicy")
				? "policy"
				: ancestors.some((parent) => parent.endsWith(".detach"))
					? "detached"
					: dispatch === "extensions.emitBoundary"
						? "forwarded"
						: "unbounded";
			yield `${dispatch}:${scope}`;
		}
		parents = [...ancestors, callee];
	}
	for (const child of Object.values(node)) yield* dispatches(child, parents);
}

it("accounts for every core extension dispatch through a bounded policy or detached notification", async () => {
	const root = new URL("../../src/core/", import.meta.url);
	const files = (await readdir(root)).filter((path) => path.endsWith(".ts"));
	const actual = await Promise.all(
		files.map(async (path) => {
			const source = await readFile(new URL(path, root), "utf8");
			return [path, [...dispatches(parseAst(source, { lang: "ts" }))].sort()] as const;
		}),
	);
	expect(Object.fromEntries(actual.filter(([, calls]) => calls.length))).toEqual(policies);
});
