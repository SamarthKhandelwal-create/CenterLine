# Installs the CenterLine KSIS helper on this Windows computer.
#
# Double-click install-windows.cmd (or right-click this file > "Run with PowerShell")
# in the CenterLine folder. It installs what the helper needs, asks for the CenterLine
# address and the helper secret once, puts a "CenterLine KSIS helper" shortcut on the
# Desktop, and starts the helper. To start it again later (after a restart, say),
# double-click that shortcut. Running this again is safe: it keeps .env.local and the
# KSIS sign-in (.ksis-profile).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $root

function Fail($message) {
  Write-Host $message -ForegroundColor Yellow
  Read-Host 'Press Enter to close'
  exit 1
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Fail 'Node.js is not installed. Install the LTS version from https://nodejs.org, then run this again.'
}

# pnpm, the version this project's lockfile was made with, run through npx (which comes
# with Node). Newer Node versions no longer include corepack, and a newer pnpm is not
# needed: this way there is nothing to install globally and no administrator rights.
$PnpmVersion = '9.12.3'
function Invoke-Pnpm {
  & npx.cmd --yes "pnpm@$PnpmVersion" @args
  if ($LASTEXITCODE -ne 0) { Fail "pnpm $($args -join ' ') did not finish (exit $LASTEXITCODE). Check the internet connection and run this again." }
}

Write-Host 'Installing the helper (a few minutes the first time)...'
# confirm-modules-purge=false: an update over packages from another pnpm version would
# otherwise stop and wait for a "Proceed? (Y/n)" answer.
Invoke-Pnpm install --frozen-lockfile --config.confirm-modules-purge=false

# The browser the helper drives. Capped at 10 minutes so a stuck download cannot hang
# the installer for good.
Write-Host 'Downloading the browser the helper uses...'
$pw = Start-Process -FilePath (Get-Command node).Source -ArgumentList "`"$root\node_modules\playwright\cli.js`"", 'install', 'chromium' -WorkingDirectory $root -NoNewWindow -PassThru
# Windows PowerShell 5.1 only reports ExitCode if the handle was opened before the exit.
$null = $pw.Handle
if (-not $pw.WaitForExit(600000)) {
  $pw.Kill()
  Fail 'Downloading the browser took more than 10 minutes and was stopped. Check the internet connection and run this again.'
}
if ($pw.ExitCode -ne 0) { Fail "Downloading the browser failed (exit $($pw.ExitCode)). Run this again." }

$envFile = Join-Path $root '.env.local'
$hasUrl = (Test-Path $envFile) -and (Select-String -Path $envFile -Pattern '^APP_URL=' -Quiet)
if (-not $hasUrl) {
  $url = Read-Host 'CenterLine address (for example https://your-centerline.vercel.app)'
  $secret = Read-Host 'KSIS helper secret (KSIS_BOT_SECRET, from the CenterLine settings on Vercel)'
  Add-Content -Path $envFile -Value "APP_URL=$($url.TrimEnd('/'))"
  Add-Content -Path $envFile -Value "KSIS_BOT_SECRET=$secret"
}

# A Desktop shortcut starts the helper (minimised). An older install started it at
# sign-in from the Startup folder; that shortcut is removed so there is one way to start it.
$node = (Get-Command node).Source
$helperArgs = "`"$root\node_modules\tsx\dist\cli.mjs`" `"$root\scripts\ksis-helper.ts`""
$oldStartup = Join-Path ([Environment]::GetFolderPath('Startup')) 'CenterLine KSIS helper.lnk'
if (Test-Path $oldStartup) { Remove-Item $oldStartup -Force }
$desktop = [Environment]::GetFolderPath('Desktop')
$shell = New-Object -ComObject WScript.Shell
$link = $shell.CreateShortcut((Join-Path $desktop 'CenterLine KSIS helper.lnk'))
$link.TargetPath = $node
$link.Arguments = $helperArgs
$link.WorkingDirectory = $root
$link.WindowStyle = 7
$link.Description = 'Opens KSIS when CenterLine asks for grades to be entered'
$link.Save()

# Start it now. If it is already running, the new copy says so and exits.
Start-Process -FilePath $node -ArgumentList "`"$root\node_modules\tsx\dist\cli.mjs`"", "`"$root\scripts\ksis-helper.ts`"" -WorkingDirectory $root -WindowStyle Minimized
Write-Host ''
Write-Host 'Done. The KSIS helper is running (minimised in the taskbar).' -ForegroundColor Green
Write-Host 'To start it again later, double-click "CenterLine KSIS helper" on the Desktop.'
Write-Host 'The first time it opens KSIS, sign in there once; it remembers you after that.'
Read-Host 'Press Enter to close'
