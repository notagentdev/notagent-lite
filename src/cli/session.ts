import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import { expandHome } from "../config/index.ts";
import { getDefaultSessionDir, type SessionInfo, type SessionListProgress, SessionManager } from "../session/index.ts";
import type { Args } from "./args.ts";

export interface TerminalStreams {
	stdin: Readable;
	stdout: Writable;
}

export function validateSessionOptions(args: Args): void {
	if (args.sessionId && !/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(args.sessionId)) {
		throw new Error(
			"Invalid --session-id: use letters, numbers, dots, underscores or hyphens, with alphanumeric ends.",
		);
	}
	if (args.sessionId && (args.session || args.resume || args.continue))
		throw new Error("--session-id cannot be combined with --session, --resume or --continue.");
	const choices = [
		args.continue && "--continue",
		args.resume && "--resume",
		args.session && "--session",
		args.fork && "--fork",
		args.noSession && "--no-session",
	].filter(Boolean);
	if (choices.length > 1) throw new Error(`Conflicting session options: ${choices.join(", ")}.`);
}

export async function ask({ stdin, stdout }: TerminalStreams, question: string, signal?: AbortSignal): Promise<string> {
	const reader = createInterface({ input: stdin, output: stdout, terminal: true });
	const closed = Promise.withResolvers<string>();
	const onClose = () => closed.resolve("");
	const onError = (error: Error) => closed.reject(error);
	reader.once("close", onClose).once("error", onError);
	try {
		return await Promise.race([reader.question(question, { signal }), closed.promise]);
	} finally {
		reader.close();
		reader.off("close", onClose).off("error", onError);
	}
}

function selectMatch(sessions: readonly SessionInfo[], reference: string): string | undefined {
	const exact = sessions.find(({ id }) => id === reference);
	if (exact) return exact.path;
	const prefixes = sessions.filter(({ id }) => id.startsWith(reference));
	if (prefixes.length > 1) throw new Error(`Session ID prefix "${reference}" is ambiguous.`);
	return prefixes[0]?.path;
}

function globalSessions(agentDir: string, override: string | undefined, signal: AbortSignal) {
	return async (progress?: SessionListProgress): Promise<SessionInfo[]> => {
		if (override) return SessionManager.listAll(override, progress, signal);
		const root = join(agentDir, "sessions");
		try {
			const directories = await readdir(root, { withFileTypes: true });
			const sessions: SessionInfo[] = [];
			for (const directory of directories) {
				signal.throwIfAborted();
				if (!directory.isDirectory()) continue;
				const path = join(root, directory.name);
				try {
					sessions.push(...(await SessionManager.listAll(path, progress, signal)));
				} catch (error) {
					signal.throwIfAborted();
					if (
						!(error instanceof Error && "code" in error && ["EACCES", "EPERM", "ENOTDIR"].includes(String(error.code)))
					)
						throw error;
					progress?.(0, 0, [], [path]);
				}
			}
			return sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
			throw error;
		}
	};
}

async function sessionPath(
	reference: string,
	cwd: string,
	sessionDir: string,
	listGlobal: () => Promise<SessionInfo[]>,
	signal: AbortSignal,
) {
	if (/[/\\]/.test(reference) || reference.endsWith(".jsonl")) return resolve(cwd, expandHome(reference));
	const exact = await SessionManager.findById(cwd, reference, sessionDir);
	if (exact) return exact;
	const local = await SessionManager.list(cwd, sessionDir, undefined, signal);
	const match = selectMatch(local, reference) ?? selectMatch(await listGlobal(), reference);
	if (!match) throw new Error(`No session found matching "${reference}".`);
	return match;
}

async function pickSession(
	cwd: string,
	sessionDir: string,
	listGlobal: (progress?: SessionListProgress) => Promise<SessionInfo[]>,
	terminal: TerminalStreams,
	signal: AbortSignal,
): Promise<string | undefined> {
	const skipped = new Set<string>();
	const progress: SessionListProgress = (_loaded, _total, _sessions, paths) => {
		for (const path of paths ?? []) skipped.add(path);
	};
	let sessions = await SessionManager.list(cwd, sessionDir, progress, signal);
	if (!sessions.length) sessions = await listGlobal(progress);
	for (const path of skipped)
		terminal.stdout.write(`Could not read session path ${path.replace(/[\p{Cc}\p{Cf}]/gu, " ")}\n`);
	if (!sessions.length) throw new Error("No sessions are available to resume.");
	const lines = sessions.map(
		({ name, firstMessage, id }, index) =>
			`  ${index + 1}. ${(name || firstMessage || id).replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 80)}`,
	);
	const answer = (
		await ask(terminal, `Resume a session\n${lines.join("\n")}\nSession number (Enter cancels): `, signal)
	).trim();
	if (!answer) return;
	const match = sessions[Number(answer) - 1];
	if (!match || !/^\d+$/.test(answer)) throw new Error(`Invalid session selection "${answer}".`);
	return match.path;
}

export async function openSession(
	args: Args,
	cwd: string,
	agentDir: string,
	configuredDir: string | undefined,
	terminal: TerminalStreams | undefined,
	signal: AbortSignal,
): Promise<SessionManager | undefined> {
	const options = args.sessionId ? { id: args.sessionId } : undefined;
	if (args.noSession) return SessionManager.inMemory(cwd, options);
	const chosenDir = args.sessionDir ?? configuredDir;
	const override = chosenDir === undefined ? undefined : resolve(cwd, expandHome(chosenDir));
	const directory = override ?? getDefaultSessionDir(cwd, agentDir);
	const listGlobal = globalSessions(agentDir, override, signal);
	if (args.continue) return SessionManager.continueRecent(cwd, directory);
	if (args.resume && !terminal) throw new Error("--resume requires a terminal. Use --session <path|id> or --continue.");
	if (args.fork)
		return SessionManager.forkFrom(
			await sessionPath(args.fork, cwd, directory, listGlobal, signal),
			cwd,
			directory,
			options,
		);
	if (args.sessionId) {
		const existing = await SessionManager.findById(cwd, args.sessionId, directory);
		if (existing) return SessionManager.open(existing, override, cwd);
	}
	if (!args.session && !args.resume) return SessionManager.create(cwd, directory, options);

	const path = args.session
		? await sessionPath(args.session, cwd, directory, listGlobal, signal)
		: terminal && (await pickSession(cwd, directory, listGlobal, terminal, signal));
	if (!path) return;
	if (!(await stat(path)).isFile()) throw new Error(`Expected a session journal at "${path}".`);
	return SessionManager.open(path, override);
}
