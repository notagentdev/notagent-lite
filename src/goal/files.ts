import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { writeFileAtomic } from "../fs/index.ts";
import { MAX_OBJECTIVE, type ObjectiveFile } from "./state.ts";

export async function materializeObjective(value: string, agentDir: string) {
	const objective = value.trim();
	if (!objective) throw new Error("Goal objective must not be empty.");
	if ([...objective].length <= MAX_OBJECTIVE) return { objective, file: undefined };
	const dir = resolve(agentDir, "goal-objectives");
	const path = join(dir, `${randomUUID()}-goal-objective.md`);
	const reference = `Read the goal objective file at ${path} before continuing.`;
	const length = [...reference].length;
	if (length > MAX_OBJECTIVE)
		throw new Error(
			`Goal objective file reference is too long: ${length} characters. Limit: ${MAX_OBJECTIVE} characters.`,
		);
	await mkdir(dir, { recursive: true });
	await writeFileAtomic(path, objective, { mode: 0o600 });
	return { objective: reference, file: { path, text: objective } };
}

export async function restoreObjectiveFile(file: ObjectiveFile, agentDir: string): Promise<void> {
	if (!ownsFile(file, agentDir)) throw new Error(`Invalid goal objective file path: ${file.path}`);
	try {
		await stat(file.path);
		return;
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}
	await mkdir(resolve(agentDir, "goal-objectives"), { recursive: true });
	await writeFileAtomic(file.path, file.text, { mode: 0o600 });
}

export async function readObjectiveFile(file: ObjectiveFile, agentDir: string): Promise<string> {
	await restoreObjectiveFile(file, agentDir);
	const bytes = await readFile(file.path);
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch (error) {
		throw new Error(`Goal objective file ${file.path} is not valid UTF-8`, { cause: error });
	}
}

export async function removeObjectiveFile(file: ObjectiveFile, agentDir: string): Promise<void> {
	if (!ownsFile(file, agentDir)) throw new Error(`Invalid goal objective file path: ${file.path}`);
	await rm(file.path, { force: true });
}

function ownsFile(file: ObjectiveFile, agentDir: string): boolean {
	const filename = file.path.slice(resolve(agentDir, "goal-objectives").length + 1);
	return (
		/^[\da-f-]{36}-goal-objective\.md$/.test(filename) && file.path === resolve(agentDir, "goal-objectives", filename)
	);
}
