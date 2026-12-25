# SPDX-License-Identifier: Apache-2.0
# CI only: put the previous release on this machine, upgrade it with the installer just built, open the
# installed app, then uninstall. smoke-packaged.mjs opens the unpacked folder, which says nothing about
# whether the installer itself works.
param([Parameter(Mandatory)][string]$Installer, [string]$Previous)
$ErrorActionPreference = 'Stop'
if (-not $env:CI) { throw 'This installs and removes ChronosUI. It only runs in CI.' }

function Get-Installed {
  Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
    Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -like 'ChronosUI*' }
}
function Invoke-Silently([string]$Path, [string]$What) {
  $process = Start-Process $Path -ArgumentList '/S' -PassThru
  $null = $process.Handle # without this, ExitCode stays empty
  if (-not $process.WaitForExit(180000)) { $process.Kill(); throw "$What did not finish within 3 minutes" }
  if ($process.ExitCode -ne 0) { throw "$What exited with $($process.ExitCode)" }
}
function Get-AppPath {
  $entries = @(Get-Installed)
  if ($entries.Count -ne 1) { throw "expected one installed ChronosUI, found $($entries.Count)" }
  $uninstaller = [regex]::Match($entries[0].UninstallString, '^"([^"]+)"').Groups[1].Value
  [pscustomobject]@{ Version = $entries[0].DisplayVersion; Uninstaller = $uninstaller; Exe = Join-Path (Split-Path $uninstaller) 'ChronosUI.exe' }
}

if ($Previous) {
  Invoke-Silently $Previous 'the previous installer'
  Write-Host "ok   installed $((Get-AppPath).Version)"
}
Invoke-Silently $Installer 'the installer'
$app = Get-AppPath
$expected = (Get-Content package.json -Raw | ConvertFrom-Json).version
if ($app.Version -ne $expected) { throw "installed $($app.Version), expected $expected" }
Write-Host "ok   installed $($app.Version) at $(Split-Path $app.Exe)"

# Between releases the version alone proves nothing: compare with what this build packaged.
$built = Get-FileHash dist/win-unpacked/resources/app.asar
$installed = Get-FileHash (Join-Path (Split-Path $app.Exe) 'resources/app.asar')
if ($built.Hash -ne $installed.Hash) { throw 'the installed app is not the one that was just built' }
Write-Host 'ok   the installed files are from this build'

node scripts/smoke-packaged.mjs $app.Exe
if ($LASTEXITCODE -ne 0) { throw 'the installed app failed the smoke test' }

# The uninstaller copies itself elsewhere and returns at once, so wait for the result instead.
Start-Process $app.Uninstaller -ArgumentList '/S' -Wait
$deadline = (Get-Date).AddSeconds(60)
while ((Test-Path $app.Exe) -or @(Get-Installed).Count -gt 0) {
  if ((Get-Date) -gt $deadline) { throw 'ChronosUI is still there a minute after uninstalling' }
  Start-Sleep 1
}
Write-Host 'ok   uninstalled'
