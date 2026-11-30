import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import { readSession } from "../../src/session/journal.ts";
import type { SessionEntry } from "../../src/session/types.ts";

export async function* journals(dir: string): AsyncGenerator<NonNullable<Awaited<ReturnType<typeof readSession>>>> {
	for (const file of await readdir(dir, { withFileTypes: true })) {
		const path = join(dir, file.name);
		if (file.isDirectory()) yield* journals(path);
		else if (file.isFile() && file.name.endsWith(".jsonl")) {
			const tree = await readSession(path);
			if (tree) yield tree;
		}
	}
}

export function entryUsage(entry: SessionEntry): Usage | undefined {
	if (entry.type === "message" && entry.message.role === "assistant") return entry.message.usage;
	if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") return entry.usage;
	return undefined;
}

export function emptyUsage() {
	return { requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, tokens: 0, cost: 0 };
}
export type UsageTotal = ReturnType<typeof emptyUsage>;

export function addUsage(total: UsageTotal, usage: Usage) {
	const { input, cacheRead, cacheWrite, output } = usage;
	if (![input, cacheRead, cacheWrite, output].every((n) => Number.isSafeInteger(n) && n >= 0))
		throw new Error("Invalid provider usage");
	total.requests++;
	total.input += input;
	total.cacheRead += cacheRead;
	total.cacheWrite += cacheWrite;
	total.output += output;
	total.reasoning += usage.reasoning ?? 0;
	total.tokens += input + cacheRead + cacheWrite + output;
	total.cost += input + cacheRead * 0.1 + cacheWrite * 1.25;
}
