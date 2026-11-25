import { dirname } from "node:path";
import type { SessionStats } from "../core/index.ts";
import { shellLiteral } from "../process/index.ts";
import { getDefaultSessionDir } from "../session/index.ts";

export function formatExitSummary(
	{ sessionId, sessionFile, tokens }: Pick<SessionStats, "sessionId" | "sessionFile" | "tokens">,
	{ cwd, agentDir, color, platform }: { cwd: string; agentDir: string; color: boolean; platform?: NodeJS.Platform },
): string | undefined {
	const { total, input, output, cacheRead, cacheWrite } = tokens;
	if (!(total || input || output || cacheRead || cacheWrite)) return;
	const count = (value: number) => value.toLocaleString("en-US");
	const cached = cacheRead ? ` (+ ${count(cacheRead)} cached)` : "";
	const cacheWritten = cacheWrite ? ` (+ ${count(cacheWrite)} cache write)` : "";
	const usage = `Token usage: total=${count(total)} input=${count(input)}${cached}${cacheWritten} output=${count(output)}`;
	if (!sessionFile) return usage;
	const directory = dirname(sessionFile);
	const unsafe = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
	const path =
		!sessionId ||
		sessionId.startsWith("-") ||
		sessionId.endsWith(".jsonl") ||
		/[/\\]/.test(sessionId) ||
		unsafe.test(sessionId) ||
		!sessionFile.endsWith(".jsonl");
	if (unsafe.test(path ? sessionFile : directory)) return usage;
	const location =
		directory === getDefaultSessionDir(cwd, agentDir) ? "" : ` --session-dir ${shellLiteral(directory, platform)}`;
	const id = /^[a-z0-9._-]+$/i.test(sessionId) ? sessionId : shellLiteral(sessionId, platform);
	const command = path
		? `notagent-lite --session ${shellLiteral(sessionFile, platform)}`
		: `notagent-lite --session ${id}${location}`;
	return `${usage} · To continue this session, run ${color ? `\x1b[36m${command}\x1b[39m` : command}`;
}
