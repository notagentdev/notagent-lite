import { stat } from "node:fs/promises";
import { win32 } from "node:path";

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
	return Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
}

async function isFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch (error) {
		if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
			return false;
		}
		throw error;
	}
}

const nativeSuffix = /\.(exe|com)$/i;
const batchSuffix = /\.(cmd|bat)$/i;

async function findWindowsCommand(command: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
	const dirs = win32.basename(command) === command ? ["", ...(envValue(env, "PATH") ?? "").split(";")] : [""];
	const pathExt = envValue(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD";
	const suffixes =
		nativeSuffix.test(command) || batchSuffix.test(command)
			? [""]
			: pathExt.split(";").filter((suffix) => /^\.(exe|com|cmd|bat)$/i.test(suffix));
	for (const dir of dirs) {
		const base = win32.resolve(cwd, dir.replace(/^"|"$/g, ""), command);
		for (const suffix of suffixes) {
			const path = base + suffix;
			if (await isFile(path)) return path;
		}
	}
	return undefined;
}

function escapeCmd(value: string): string {
	return value.replace(/[()\][%!^"`<>&|;, \t*?]/g, "^$&");
}

function escapeBatchArg(arg: string, forwardsArgs: boolean): string {
	// Quote for the native argv parser, then escape for each cmd parsing pass.
	const nativeArg = arg.replace(/\\+|"/g, (match, index: number) => {
		if (match === '"') return '\\"';
		const next = arg[index + match.length];
		return next === '"' || next === undefined ? match + match : match;
	});
	const quoted = `"${nativeArg}"`;
	const escaped = escapeCmd(quoted);
	return forwardsArgs ? escapeCmd(escaped) : escaped;
}

export async function resolveWindowsCommand(
	command: string,
	args: readonly string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	hostEnv: NodeJS.ProcessEnv,
): Promise<{ command: string; args: readonly string[]; windowsVerbatimArguments?: true }> {
	const resolved = await findWindowsCommand(command, cwd, env);
	if (!resolved || !batchSuffix.test(resolved)) return { command: resolved ?? command, args };

	if (args.some((arg) => /[\r\n]/.test(arg)))
		throw new RangeError("Windows batch arguments cannot contain line breaks");
	const npmShim = /[\\/]node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(resolved);
	const invocation = [escapeCmd(resolved), ...args.map((arg) => escapeBatchArg(arg, npmShim))].join(" ");
	const systemRoot = envValue(hostEnv, "SYSTEMROOT") || "C:\\Windows";
	return {
		command: envValue(hostEnv, "COMSPEC") || win32.join(systemRoot, "System32", "cmd.exe"),
		args: ["/d", "/v:off", "/s", "/c", `"${invocation}"`],
		windowsVerbatimArguments: true,
	};
}
