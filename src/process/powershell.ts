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
} from "./index.ts";

const SCRIPT_ENV = "NOTAGENT_LITE_POWERSHELL_SCRIPT";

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

function scriptArgs(hasStdin: boolean): string[] {
	const readStdin = hasStdin
		? `$notagentLiteStdin = [IO.File]::ReadAllLines($env:${SCRIPT_ENV} + '.stdin', $utf8)`
		: "";
	return powerShellArgs(`
try {
	$utf8 = [System.Text.UTF8Encoding]::new($false)
	[Console]::InputEncoding = $utf8
	[Console]::OutputEncoding = $utf8
	$OutputEncoding = $utf8
	if ($null -ne $PSStyle) { $PSStyle.OutputRendering = 'PlainText' }
	if ($PSVersionTable.PSVersion.Major -ge 7) { $ErrorView = 'ConciseView' }
	$source = [IO.File]::ReadAllText($env:${SCRIPT_ENV}, $utf8)
	${readStdin}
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
$notagentLiteCommand = __COMMAND__
if ($notagentLiteCommand -is [string] -and $notagentLiteCommand) {
	$notagentLiteCommand = $ExecutionContext.SessionState.InvokeCommand.GetCommand($notagentLiteCommand, [System.Management.Automation.CommandTypes]::All)
}
if ($notagentLiteCommand -is [System.Management.Automation.AliasInfo]) { $notagentLiteCommand = $notagentLiteCommand.ResolvedCommand }
if ($notagentLiteCommand -is [System.Management.Automation.ApplicationInfo] -and $LASTEXITCODE -is [int]) { exit $LASTEXITCODE }
'@.Replace('__COMMAND__', $nameExpression) + [char]10
			}
		}
	}
	# Windows PowerShell 5.1 marks a pipeline failed when it redirects native stderr,
	# even when the executable succeeded. Only forgive new native stderr records.
	$legacyPipeline = $false
	if ($PSVersionTable.PSVersion.Major -eq 5 -and
		$last -is [System.Management.Automation.Language.PipelineAst] -and $last.PipelineElements.Count -gt 1) {
		foreach ($redirection in $last.PipelineElements.Redirections) {
			if ($redirection -is [System.Management.Automation.Language.MergingRedirectionAst] -and
				$redirection.FromStream -eq 'Error' -and $redirection.ToStream -eq 'Output') {
				$legacyPipeline = $true
				break
			}
		}
	}
	if ($legacyPipeline) {
		$status += @'
if ($LASTEXITCODE -eq 0 -and $Error.Count -gt 0 -and -not [object]::ReferenceEquals($Error[0], $notagentLitePreviousError)) {
	$notagentLiteOnlyNativeStderr = $true
	foreach ($notagentLiteError in $Error) {
		if ([object]::ReferenceEquals($notagentLiteError, $notagentLitePreviousError)) { break }
		if ($notagentLiteError.FullyQualifiedErrorId -notin 'NativeCommandError', 'NativeCommandErrorMessage') {
			$notagentLiteOnlyNativeStderr = $false
			break
		}
	}
	if ($notagentLiteOnlyNativeStderr) { exit 0 }
}
'@ + [char]10
	}
	$status += 'exit 1'
	if ($null -ne $end -and $end.Statements.Count -gt 0) {
		$offset = $last.Extent.EndOffset
		$source = $source.Insert($offset, [string][char]10 + $status + [char]10)
		if ($legacyPipeline) {
			$source = $source.Insert($last.Extent.StartOffset, '$notagentLitePreviousError = $Error[0]; ')
		}
	} elseif ($null -ne $end -and -not $end.Unnamed) {
		$source = $source.Insert($end.Extent.EndOffset - 1, [string][char]10 + $status + [char]10)
	} elseif ($null -eq $end) {
		$source += [string][char]10 + 'end {' + [char]10 + $status + [char]10 + '}'
	} else {
		$source += [string][char]10 + [char]10 + $status
	}
	$notagentLiteUserScript = [scriptblock]::Create($source)
	# A one-line invocation keeps Write-Error from pointing at bootstrap lines.
	& ([scriptblock]::Create('${hasStdin ? "$notagentLiteStdin | " : ""}& $notagentLiteUserScript'))
} catch {
	[Console]::Error.WriteLine($_.ToString())
	exit 1
}
`);
}

const scriptWithStdin = scriptArgs(true);
const scriptWithoutStdin = scriptArgs(false);

export function runPowerShell(
	executable: string,
	script: string,
	options: SpawnOwnedOptions,
	host: ProcessHost,
	{
		remove = rm,
		report = (message: string) => process.emitWarning(message),
	}: {
		remove?: typeof rm;
		report?: (message: string) => void;
	} = {},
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
			directory = await mkdtemp(join(tmpdir(), "notagent-lite-powershell-"));
			const scriptPath = join(directory, "command.ps1");
			const fileOptions = { flag: "wx", mode: 0o600, signal };
			await writeFile(scriptPath, script, fileOptions);
			// Pipeline input and the real stdin pipe are independent. Native readers
			// and Console.In still receive the original UTF-8 bytes on stdin.
			const { stdin } = options;
			if (stdin !== undefined) await writeFile(`${scriptPath}.stdin`, stdin, fileOptions);
			if (signal.aborted) return { kind: "aborted" };
			const env = { ...(options.env ?? host.env), [SCRIPT_ENV]: scriptPath };
			child = spawnOwned(
				executable,
				stdin === undefined ? scriptWithoutStdin : scriptWithStdin,
				{ ...options, env, signal },
				host,
			);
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
			if (directory) await remove(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		} catch (error) {
			report(`Could not remove temporary PowerShell script: ${String(error)}`);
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
