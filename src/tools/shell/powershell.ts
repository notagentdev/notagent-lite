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
		"-OutputFormat",
		"Text",
		"-Command",
		// Keep the fixed launcher free of quotes that require Windows argv escaping.
		`Invoke-Expression ([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${Buffer.from(bootstrap, "utf16le").toString("base64")}')))`,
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

	# A native status has meaning only for an identifiable final native command.
	$status = 'if ($?) { exit 0 }' + [char]10
	$end = $block.Ast.EndBlock
	if ($null -ne $end -and $end.Statements.Count -gt 0) {
		$last = $end.Statements[$end.Statements.Count - 1]
		if ($last -is [System.Management.Automation.Language.PipelineAst] -and $last.PipelineElements.Count -eq 1) {
			$command = $last.PipelineElements[0]
			if ($command -is [System.Management.Automation.Language.CommandAst] -and
				$command.InvocationOperator -ne [System.Management.Automation.Language.TokenKind]::Dot) {
				$name = $command.GetCommandName()
				if ($null -ne $name) {
					$nameExpression = "'" + $name.Replace("'", "''") + "'"
				} elseif ($command.CommandElements[0] -is [System.Management.Automation.Language.VariableExpressionAst]) {
					$nameExpression = $command.CommandElements[0].Extent.Text
				} else {
					$nameExpression = '$null'
				}
				$status += @'
$bpiCommand = __COMMAND__
if ($bpiCommand -is [string] -and $bpiCommand) {
	$bpiCommand = $ExecutionContext.SessionState.InvokeCommand.GetCommand($bpiCommand, [System.Management.Automation.CommandTypes]::All)
}
if ($bpiCommand -is [System.Management.Automation.AliasInfo]) { $bpiCommand = $bpiCommand.ResolvedCommand }
if ($bpiCommand -is [System.Management.Automation.ApplicationInfo] -and $LASTEXITCODE -is [int]) { exit $LASTEXITCODE }
'@.Replace('__COMMAND__', $nameExpression) + [char]10
			}
		}
	}
	$status += 'exit 1'
	if ($null -ne $end -and $end.Statements.Count -gt 0) {
		$offset = $last.Extent.EndOffset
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
	let directory: string | undefined;
	async function run(): Promise<ProcessOutcome> {
		try {
			if (signal.aborted) return { kind: "aborted" };
			directory = await mkdtemp(join(tmpdir(), "bpi-powershell-"));
			const scriptPath = join(directory, "command.ps1");
			await writeFile(scriptPath, script, { flag: "wx", mode: 0o600, signal });
			if (signal.aborted) return { kind: "aborted" };
			const env = { ...(options.env ?? host.env), [SCRIPT_ENV]: scriptPath };
			child = spawnOwned(executable, SCRIPT_ARGS, { ...options, env, signal }, host);
			child.stdout.pipe(stdout, { end: false });
			child.stderr.pipe(stderr, { end: false });
			return await child.done;
		} catch (error) {
			return signal.aborted
				? { kind: "aborted" }
				: { kind: "spawn-error", error: error instanceof Error ? error : new Error(String(error)) };
		}
	}
	const done = run().then(async (outcome) => {
		try {
			if (directory) await rm(directory, { recursive: true, force: true });
		} catch (error) {
			stderr.write(`Could not remove temporary PowerShell script: ${String(error)}\n`);
		} finally {
			stdout.end();
			stderr.end();
		}
		return outcome;
	});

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
