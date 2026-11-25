import { basename, resolve } from "node:path";
import { APP_NAME, expandHome } from "../../config/index.ts";
import type { SessionRuntime } from "../../core/index.ts";
import { writeFileAtomic } from "../../fs/index.ts";

function escapeHtml(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function renderMessage(message: unknown): string {
	if (typeof message === "string") return `<pre>${escapeHtml(message)}</pre>`;
	if (Array.isArray(message)) return message.map(renderMessage).join("\n");
	if (message && typeof message === "object" && "type" in message) {
		if (message.type === "text" && "text" in message && typeof message.text === "string") {
			return renderMessage(message.text);
		}
		if (
			message.type === "image" &&
			"mimeType" in message &&
			"data" in message &&
			typeof message.mimeType === "string" &&
			/^image\/(?:png|jpeg|gif|webp)$/.test(message.mimeType) &&
			typeof message.data === "string" &&
			/^[A-Za-z0-9+/]*={0,2}$/.test(message.data)
		) {
			return `<img alt="Attachment" src="data:${message.mimeType};base64,${message.data}">`;
		}
	}
	return renderMessage(JSON.stringify(message, null, 2) ?? "");
}

export async function exportSessionHtml(
	runtime: SessionRuntime,
	outputPath?: string,
	signal?: AbortSignal,
): Promise<string> {
	const session = runtime.sessionManager;
	const file = session.getSessionFile();
	if (!file) throw new Error("Cannot export in-memory session to HTML");
	if (!session.isPersisted()) throw new Error("Nothing to export yet - start a conversation first");
	const path = outputPath ? expandHome(outputPath) : `${APP_NAME}-session-${basename(file, ".jsonl")}.html`;
	const destination = resolve(session.getCwd(), path);
	if (destination === resolve(file)) throw new Error("Cannot overwrite the session journal with HTML");
	const title = escapeHtml(runtime.sessionName || "Session transcript");
	const messages = session.getBranch().flatMap((entry) => {
		if (entry.type === "message") {
			const { message } = entry;
			const content = "content" in message ? message.content : message;
			return [`<article><h2>${escapeHtml(message.role)}</h2>${renderMessage(content)}</article>`];
		}
		if (entry.type === "custom_message") {
			return [`<article><h2>${escapeHtml(entry.customType)}</h2>${renderMessage(entry.content)}</article>`];
		}
		if (entry.type === "compaction" || entry.type === "branch_summary") {
			return [`<article><h2>Summary</h2>${renderMessage(entry.summary)}</article>`];
		}
		return [];
	});
	const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${title}</title>
<style>
:root { color-scheme: light dark; font: 1rem/1.5 system-ui, sans-serif; }
body { max-width: 70ch; margin: auto; padding: 1rem; }
article { border-top: 1px solid GrayText; padding-bottom: .5rem; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; }
img { max-width: 100%; }
</style>
<main><h1>${title}</h1>
${messages.join("\n")}
</main></html>
`;
	await writeFileAtomic(destination, html, { mode: 0o600, signal });
	return path;
}
