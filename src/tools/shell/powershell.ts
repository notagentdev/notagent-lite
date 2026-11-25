import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
	type OwnedProcess,
	type ProcessHost,
	type ProcessOutcome,
	type SpawnOwnedOptions,
	spawnOwned,
} from "../../process/index.ts";

const SCRIPT_ENV = "BPI_POWERSHELL_SCRIPT";

export function powerShellArgs(bootstrap: string): string[] {
	return [
		"-NoLogo",
		"-NoProfile",
		"-NonInteractive",
		"-EncodedCommand",
		Buffer.from(bootstrap, "utf16le").toString("base64"),
	];
}

const SCRIPT_ARGS = powerShellArgs(`
try {
	$utf8 = [System.Text.UTF8Encoding]::new($false)
	[Console]::InputEncoding = $utf8
	[Console]::OutputEncoding = $utf8
	$OutputEncoding = $utf8
	$source = [IO.File]::ReadAllText($env:${SCRIPT_ENV}, $utf8)
	Remove-Item Env:${SCRIPT_ENV}
	$block = [scriptblock]::Create($source)

	# Capture $? within the script block. Invoking the block itself can reset it.
	$status = @'
if ($?) { exit 0 }
if ($LASTEXITCODE -is [int] -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if ($LASTEXITCODE -eq 0 -and $Error[0].FullyQualifiedErrorId -like 'NativeCommandError*') { exit 0 }
exit 1
'@
	$end = $block.Ast.EndBlock
	if ($null -ne $end -and $end.Statements.Count -gt 0) {
		$offset = $end.Statements[$end.Statements.Count - 1].Extent.EndOffset
		$source = $source.Insert($offset, [string][char]10 + $status + [char]10)
	} elseif ($null -ne $end -and -not $end.Unnamed) {
		$source = $source.Insert($end.Extent.EndOffset - 1, [string][char]10 + $status + [char]10)
	} elseif ($null -eq $end) {
		$source += [string][char]10 + 'end {' + [char]10 + $status + [char]10 + '}'
	} else {
		$source += [string][char]10 + [char]10 + $status
	}
	& ([scriptblock]::Create($source))
} catch {
	[Console]::Error.WriteLine($_.ToString())
	exit 1
}
`);

export function runPowerShell(
	executable: string,
	script: string,
	options: SpawnOwnedOptions,
	host: ProcessHost,
): OwnedProcess {
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const controller = new AbortController();
	const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
	let child: OwnedProcess | undefined;
	const started = performance.now();
	const done = (async (): Promise<ProcessOutcome> => {
		let directory: string | undefined;
		try {
			if (signal.aborted) return { kind: "aborted" };
			directory = await mkdtemp(join(tmpdir(), "bpi-powershell-"));
			const scriptPath = join(directory, "command.ps1");
			await writeFile(scriptPath, script, { flag: "wx", mode: 0o600, signal });
			if (signal.aborted) return { kind: "aborted" };
			const timeoutMs = options.timeoutMs === undefined ? undefined : options.timeoutMs - (performance.now() - started);
			if (timeoutMs !== undefined && timeoutMs <= 0) return { kind: "timeout" };

			const env = { ...(options.env ?? host.env), [SCRIPT_ENV]: scriptPath };
			child = spawnOwned(executable, SCRIPT_ARGS, { ...options, env, signal, timeoutMs }, host);
			child.stdout.pipe(stdout, { end: false });
			child.stderr.pipe(stderr, { end: false });
			return await child.done;
		} catch (error) {
			return signal.aborted
				? { kind: "aborted" }
				: { kind: "spawn-error", error: error instanceof Error ? error : new Error(String(error)) };
		} finally {
			stdout.end();
			stderr.end();
			if (directory) await rm(directory, { recursive: true, force: true });
		}
	})().catch(
		(error: unknown): ProcessOutcome => ({
			kind: "spawn-error",
			error: new Error("Could not remove temporary PowerShell script", { cause: error }),
		}),
	);

	return {
		get pid() {
			return child?.pid;
		},
		stdout,
		stderr,
		done,
		async kill() {
			controller.abort();
			await child?.kill();
			await done;
		},
	};
}
