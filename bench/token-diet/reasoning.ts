// Offline replay of the historical Codex and Cline Pass request builders. Only counts leave this process.

import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { stream as completions } from "@earendil-works/pi-ai/api/openai-completions";
import { convertResponsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { OPENAI_CODEX_MODELS } from "@earendil-works/pi-ai/providers/openai-codex.models";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { convertToLlm, isContextMessage } from "../../src/core/request.ts";
import { foldReplacements } from "../../src/fold/replacements.ts";
import { clinePassModels } from "../../src/models/cline-pass.models.ts";
import { projectBranch } from "../../src/session/projection.ts";
import { journals } from "./usage.ts";

const model = OPENAI_CODEX_MODELS["gpt-6.2-sol"];
const counts = {
	requests: 0,
	multipleUserTurns: 0,
	withOldReasoning: 0,
	oldBlocks: 0,
	oldVisibleTokensEstimate: 0,
	oldWireItems: 0,
	oldEncryptedFieldBytes: 0,
	currentWireItems: 0,
	oldWithPairedToolIds: 0,
	requestsWithReportedRemovals: 0,
};
const deepseek = clinePassModels.find((m) => m.id === "cline-pass/deepseek-v4.1-flash-1017");
const chat = {
	requests: 0,
	multipleUserTurns: 0,
	withOldReasoning: 0,
	oldWireItems: 0,
	oldEstimatedTokens: 0,
	allEstimatedTokens: 0,
	oldVisibleTokens: 0,
	allVisibleTokens: 0,
};
async function chatFields(messages: AgentMessage[]) {
	if (!deepseek) throw Error("Missing catalog model");
	let fields: string[] | undefined;
	const result = await completions(
		deepseek,
		normalizeContext({ messages: convertToLlm(messages.filter(isContextMessage)) }),
		{
			apiKey: "offline",
			env: {},
			fetch: async () => {
				throw Error("Unexpected transport call");
			},
			onPayload(body) {
				if (typeof body !== "object" || !body || !("messages" in body) || !Array.isArray(body.messages))
					throw Error("Missing request messages");
				fields = body.messages
					.filter((m) => m.role === "assistant")
					.flatMap((m) =>
						[
							m.reasoning_content,
							m.reasoning_text,
							m.reasoning,
							...(Array.isArray(m.reasoning_details) ? m.reasoning_details.map((d: unknown) => JSON.stringify(d)) : []),
						].filter((v): v is string => typeof v === "string" && v.length > 0),
					);
				throw Error("Captured offline");
			},
		},
	).result();
	if (!fields || result.errorMessage !== "Captured offline") throw Error("Unable to capture offline request");
	return fields;
}
for await (const tree of journals(process.argv[2] ?? join(homedir(), ".notagent-lite", "agent", "sessions"))) {
	for (const entry of tree.getEntries()) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;

		const branch = tree.getBranch(entry.parentId);
		const { messages } = projectBranch(branch, foldReplacements(branch));
		const lastUser = messages.findLastIndex((m) => m.role === "user");
		if (entry.message.provider === "cline-pass" && entry.message.model === deepseek?.id) {
			chat.requests++;
			if (messages.filter((m) => m.role === "user").length > 1) chat.multipleUserTurns++;
			for (const [i, m] of messages.entries())
				if (m.role === "assistant")
					for (const b of m.content)
						if (b.type === "thinking") {
							const n = Math.ceil(b.thinking.length / 4);
							chat.allVisibleTokens += n;
							if (i < lastUser) chat.oldVisibleTokens += n;
						}
			const full = await chatFields(messages);
			const withoutOld = await chatFields(
				messages.map((m, i) =>
					i < lastUser && m.role === "assistant"
						? { ...m, content: m.content.filter((b) => b.type !== "thinking") }
						: m,
				),
			);
			const tokens = (fields: string[]) => fields.reduce((s, f) => s + Math.ceil(f.length / 4), 0);
			const old = full.length - withoutOld.length;
			chat.oldWireItems += old;
			if (old) chat.withOldReasoning++;
			chat.oldEstimatedTokens += tokens(full) - tokens(withoutOld);
			chat.allEstimatedTokens += tokens(full);
			continue;
		}
		if (entry.message.provider !== model.provider || entry.message.model !== model.id) continue;
		counts.requests++;
		if (entry.message.diagnostics?.some((d) => d.type === "openai_input_transformations"))
			counts.requestsWithReportedRemovals++;
		if (messages.filter((m) => m.role === "user").length > 1) counts.multipleUserTurns++;
		const oldIds = new Set<string>();
		for (const m of messages.slice(0, Math.max(0, lastUser))) {
			if (m.role !== "assistant" || !isContextMessage(m)) continue;
			const calls = m.content.some((b) => b.type === "toolCall" && b.id.includes("|fc_"));
			for (const b of m.content) {
				if (b.type !== "thinking") continue;
				counts.oldBlocks++;
				counts.oldVisibleTokensEstimate += Math.ceil(b.thinking.length / 4);
				if (!b.thinkingSignature) continue;
				const item = JSON.parse(b.thinkingSignature);
				if (typeof item.id === "string") {
					oldIds.add(item.id);
					if (calls) counts.oldWithPairedToolIds++;
				}
			}
		}
		const wire = convertResponsesMessages(
			model,
			normalizeContext({ messages: convertToLlm(messages.filter(isContextMessage)) }),
			new Set(["openai", "openai-codex", "opencode"]),
			{ supportsMidConvoSystemMessages: model.compat?.supportsMidConvoSystemMessages },
		);
		let old = 0;
		for (const item of wire) {
			if (!("type" in item) || item.type !== "reasoning") continue;
			if (oldIds.has(item.id)) {
				old++;
				counts.oldEncryptedFieldBytes += Buffer.byteLength(item.encrypted_content ?? "");
			} else counts.currentWireItems++;
		}
		counts.oldWireItems += old;
		if (old) counts.withOldReasoning++;
	}
}
console.log(JSON.stringify({ codex: counts, deepseek: chat }, null, 2));
