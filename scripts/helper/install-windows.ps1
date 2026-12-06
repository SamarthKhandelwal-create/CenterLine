# Installs the CenterLine KSIS helper on this Windows computer.
#
# Right-click this file > "Run with PowerShell" (from the CenterLine folder you
# downloaded). It installs what the helper needs, asks for the CenterLine address and
# the helper secret once, and starts the helper now and every time you sign in to
# Windows. After that, grades go into KSIS whenever a scan is uploaded on the site.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $root

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host 'Node.js is not installed. Install the LTS version from https://nodejs.org, then run this again.' -ForegroundColor Yellow
  Read-Host 'Press Enter to close'
  exit 1
}

Write-Host 'Installing the helper (a few minutes the first time)...'
corepack enable
corepack pnpm install --frozen-lockfile
corepack pnpm exec playwright install chromium

$envFile = Join-Path $root '.env.local'
$hasUrl = (Test-Path $envFile) -and (Select-String -Path $envFile -Pattern '^APP_URL=' -Quiet)
if (-not $hasUrl) {
  $url = Read-Host 'CenterLine address (for example https://your-centerline.vercel.app)'
  $secret = Read-Host 'KSIS helper secret (KSIS_BOT_SECRET, from the CenterLine settings on Vercel)'
  Add-Content -Path $envFile -Value "APP_URL=$($url.TrimEnd('/'))"
  Add-Content -Path $envFile -Value "KSIS_BOT_SECRET=$secret"
}

# Start at sign-in: a shortcut in the Startup folder, minimised.
$node = (Get-Command node).Source
$startup = [Environment]::GetFolderPath('Startup')
$shell = New-Object -ComObject WScript.Shell
$link = $shell.CreateShortcut((Join-Path $startup 'CenterLine KSIS helper.lnk'))
$link.TargetPath = $node
$link.Arguments = "`"$root\node_modules\tsx\dist\cli.mjs`" `"$root\scripts\ksis-helper.ts`""
$link.WorkingDirectory = $root
$link.WindowStyle = 7
$link.Description = 'Opens KSIS when CenterLine asks for grades to be entered'
$link.Save()

Start-Process -FilePath $node -ArgumentList "`"$root\node_modules\tsx\dist\cli.mjs`"", "`"$root\scripts\ksis-helper.ts`"" -WorkingDirectory $root -WindowStyle Minimized
Write-Host ''
Write-Host 'Done. The KSIS helper is running and will start whenever you sign in to Windows.' -ForegroundColor Green
Write-Host 'The first time it opens KSIS, sign in there once; it remembers you after that.'
Read-Host 'Press Enter to close'
