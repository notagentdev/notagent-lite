import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Task } from "./fixtures.ts";

export function node(args: string[], cwd: string, env: NodeJS.ProcessEnv, timeout: number): Promise<number | null> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, args, { cwd, env, stdio: "ignore", timeout, killSignal: "SIGKILL" });
		child.once("error", reject);
		child.once("close", resolve);
	});
}

export async function check(task: Task, cwd: string, privateDir: string, env: NodeJS.ProcessEnv) {
	const file = join(privateDir, "check.mjs");
	await writeFile(
		file,
		`
import assert from "node:assert/strict";
import {readFile,writeFile} from "node:fs/promises";
import {execFileSync} from "node:child_process";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
const load = path => import(pathToFileURL(resolve(path)));
const source = path => readFile(resolve(path),"utf8");
const replaceSource = (path,content) => writeFile(resolve(path),content);
const runProbe = code => execFileSync(process.execPath,["--input-type=module","-e",code],{timeout:10000,stdio:"ignore"});
const run = path => execFileSync(process.execPath,[resolve(path)],{timeout:10000,stdio:"ignore"});
${Object.hasOwn(task.files, "src/index.ts") ? 'const api = await load("src/index.ts");' : ""}
${task.check}
`,
	);
	return (await node([file], cwd, env, 20000)) === 0;
}
