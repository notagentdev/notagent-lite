import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { foldReplacements } from "../../src/fold/replacements.ts";
import { projectBranch } from "../../src/session/projection.ts";
import { SystemState } from "../../src/session/system-state.ts";
import { estimateTokens } from "../../src/session/tokens.ts";
import { addUsage, emptyUsage, entryUsage, journals } from "./usage.ts";

const volume = new Map<string, number>();
function charge(key: string, n: number) {
	volume.set(key, (volume.get(key) ?? 0) + n);
}

function attribute(message: AgentMessage) {
	if (message.role === "assistant") {
		for (const block of message.content)
			charge(
				block.type === "toolCall" ? "assistant calls" : `assistant ${block.type}`,
				estimateTokens({ ...message, content: [block] }),
			);
	} else charge(message.role === "toolResult" ? `tool/${message.toolName}` : message.role, estimateTokens(message));
}

const usage = emptyUsage();
const sessionRequests: number[] = [];
const taskRequests: number[] = [];
const resentPerRequest: number[] = [];
let noSystem = 0;
let side = 0;
for await (const tree of journals(process.argv[2] ?? join(homedir(), ".notagent-lite", "agent", "sessions"))) {
	let previous = new Set<string>();
	let sessionCount = 0;
	let turnCount = 0;
	for (const entry of tree.getEntries()) {
		if (entry.type === "message" && entry.message.role === "user" && turnCount) {
			taskRequests.push(turnCount);
			turnCount = 0;
		}
		const bill = entryUsage(entry);
		if (!bill) continue;
		addUsage(usage, bill);
		sessionCount++;
		turnCount++;
		if (entry.type !== "message") {
			side++;
			continue;
		}
		const branch = tree.getBranch(entry.parentId);
		const projection = projectBranch(branch, foldReplacements(branch));
		const current = new Set<string>();
		let resent = 0;
		const system = new SystemState();
		for (const { sourceEntry, messages } of projection.entries) {
			for (const message of messages) {
				if (message.role === "system") {
					system.apply(message);
					continue;
				}
				attribute(message);
				// Fold summaries and context edits may change the contents at a retained entry ID.
				const key = JSON.stringify([sourceEntry.id, message.role, "content" in message ? message.content : message]);
				if (previous.has(key)) resent += estimateTokens(message);
				current.add(key);
			}
		}
		if (system.timestamp === undefined) noSystem++;
		const { toolsAdded, ...prompt } = system.head();
		charge("system prompt", estimateTokens(prompt));
		charge("tool declarations", toolsAdded ? Math.ceil(JSON.stringify(toolsAdded).length / 4) : 0);
		resentPerRequest.push(resent);
		previous = current;
	}
	if (turnCount) taskRequests.push(turnCount);
	sessionRequests.push(sessionCount);
}
function distribution(values: number[]) {
	values.sort((a, b) => a - b);
	const sum = values.reduce((a, b) => a + b, 0);
	return {
		count: values.length,
		sum,
		mean: sum / values.length,
		median: values[Math.floor((values.length - 1) / 2)],
		p90: values[Math.ceil(values.length * 0.9) - 1],
		max: values.at(-1),
	};
}
console.log(
	JSON.stringify(
		{
			usage,
			sessionRequests: distribution(sessionRequests),
			taskRequests: distribution(taskRequests),
			resentPerRequest: distribution(resentPerRequest),
			side,
			requestsWithoutSystemTranscript: noSystem,
			estimatedInput: Object.fromEntries([...volume].sort((a, b) => b[1] - a[1])),
		},
		null,
		2,
	),
);
