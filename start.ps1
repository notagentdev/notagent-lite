# Runs notagent-lite from the sources of this checkout, without a build.
#
#   .\start.ps1 [--no-env] [notagent-lite arguments...]
#
# --no-env removes the model providers' credential variables from the environment first, to try
# the program without keys.
$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
# Under this condition the workspace package resolves to its sources, so no stale build is used.
$condition = "--conditions=notagent-lite-source"

$noEnv = $false
$forwardArgs = New-Object System.Collections.Generic.List[string]
foreach ($arg in $args) {
	if ($arg -eq "--no-env") {
		$noEnv = $true
	} else {
		$forwardArgs.Add($arg)
	}
}

if ($noEnv) {
	$names = & node $condition (Join-Path $scriptDir "scripts/provider-env.ts")
	if ($LASTEXITCODE -ne 0) {
		exit $LASTEXITCODE
	}
	foreach ($name in $names) {
		if ($name -match "^[A-Za-z_][A-Za-z0-9_]*$") {
			Remove-Item -Path "Env:$name" -ErrorAction SilentlyContinue
		}
	}
	[Console]::Error.WriteLine("Running without provider credentials from the environment.")
}

& node $condition (Join-Path $scriptDir "src/cli.ts") @forwardArgs
exit $LASTEXITCODE
