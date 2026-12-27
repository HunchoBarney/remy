<#
Sets this PC up to do coding work for Remy. The work runs in Docker containers that can't see the PC's files.
"Set up this PC.cmd" starts it. Running it again repairs or updates, and never signs in twice.

  powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1 [-Do setup|check|remove]
#>
param(
    [ValidateSet('setup', 'check', 'remove')][string]$Do = 'setup',
    [string]$Brain = $(if ($env:REMY_BRAIN) { $env:REMY_BRAIN } else { 'https://remy-brain.gokayakusa.workers.dev' }),
    [string]$Name = [Environment]::MachineName,
    [string]$Folder = $(if ($env:REMY_FOLDER) { $env:REMY_FOLDER } else { Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Remy/Runner' }),
    [int]$DockerWait = 180
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$Source = Split-Path -Parent $PSScriptRoot
$Codex = '/opt/codex/bin/codex'

function Step([string]$Text) { Write-Host ''; Write-Host $Text -ForegroundColor Cyan }
function Quit([string]$Text) { Write-Host ''; Write-Host $Text -ForegroundColor Yellow; exit 1 }
# Docker reports progress as errors, which mustn't end the script.
function Invoke-Docker { $ErrorActionPreference = 'Continue'; & $script:Docker @args }
function Invoke-Compose { Invoke-Docker compose --progress quiet -f (Join-Path $Folder 'sandbox/compose.yaml') @args }
# Without this they would take what he types for the setup.
function Invoke-Once { Invoke-Compose run --rm -T --interactive=false @args }
function Start-Runner {
    Invoke-Compose up -d
    if ($LASTEXITCODE -ne 0) { Quit "Remy's containers couldn't start. Restart Docker Desktop, then run this again." }
}
# Codex's sign-in is for one Codex at a time, so nothing touches it while the runner may still be using it.
function Stop-Runner {
    Invoke-Compose stop runner
    if ($LASTEXITCODE -ne 0) { Quit "The coding work on this PC couldn't be stopped, so nothing more was changed. Restart Docker Desktop, then run this again." }
}
function Invoke-Check { Invoke-Compose exec -T --interactive=false runner node src/check.ts }
function Invoke-Codex { Invoke-Once -u 10002:10002 -e HOME=/data/codex -e CODEX_HOME=/data/codex runner $Codex @args }

function Get-Engine {
    $text = Invoke-Docker info --format '{{.OSType}} {{.NCPU}} {{.MemTotal}} {{.ServerVersion}}' 2>$null
    if ($LASTEXITCODE -ne 0 -or "$text" -notmatch '^(\w+) (\d+) (\d+) (\d+)\.') { return $null }
    return @{ Type = $Matches[1]; Cpus = [int]$Matches[2]; Memory = [math]::Floor([long]$Matches[3] / 1GB); Version = [int]$Matches[4] }
}

# Docker Desktop is installed for everyone on the PC, or for him alone.
function Find-DockerFile([string]$Name) {
    foreach ($at in @($env:ProgramFiles, 'Docker\Docker'), @($env:LOCALAPPDATA, 'Programs\DockerDesktop')) {
        if (-not $at[0]) { continue }
        $file = Join-Path (Join-Path $at[0] $at[1]) $Name
        if (Test-Path $file) { return $file }
    }
}

function Find-Docker {
    $found = Get-Command docker -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) { return $found.Source }
    # Right after Docker is installed, windows that were already open don't know it yet.
    return Find-DockerFile 'resources\bin\docker.exe'
}

function Start-Docker {
    $script:Docker = Find-Docker
    if (-not $script:Docker) {
        Quit "Remy needs Docker Desktop, which isn't on this PC.`nInstall it from https://www.docker.com/products/docker-desktop/ , open it once, then run this again."
    }
    $engine = Get-Engine
    if (-not $engine) {
        Write-Host 'Docker is not running. Starting it...'
        $app = Find-DockerFile 'Docker Desktop.exe'
        if ($app) { Start-Process $app }
        $until = (Get-Date).AddSeconds($DockerWait)
        while (-not $engine -and (Get-Date) -lt $until) { Start-Sleep -Seconds 3; $engine = Get-Engine }
        if (-not $engine) { Quit "Docker didn't start. Open Docker Desktop, wait until it says it is running, then run this again." }
    }
    if ($engine.Type -ne 'linux') { Quit 'Docker is set to Windows containers. Right-click its icon near the clock, choose "Switch to Linux containers", then run this again.' }
    if ($engine.Version -lt 28) { Quit 'This Docker is too old to keep agents apart. Update Docker Desktop, then run this again.' }
    if ($engine.Memory -lt 3) { Quit "Docker has only $($engine.Memory) GB of memory. Give it at least 4 GB, then run this again." }
    return $engine
}

function Install-Files($Engine) {
    if ([IO.Path]::GetFullPath($Source) -ne [IO.Path]::GetFullPath($Folder)) {
        foreach ($part in 'src', 'sandbox', 'pc') {
            $to = Join-Path $Folder $part
            if (Test-Path $to) { Remove-Item -Recurse -Force $to }
            New-Item -ItemType Directory -Force $to | Out-Null
            Copy-Item -Recurse -Force (Join-Path $Source "$part/*") $to
        }
        Copy-Item -Force (Join-Path $Source 'package.json') $Folder
    }
    # The rest stays for Windows and for what else he runs.
    $memory = [math]::Max(2, [math]::Floor($Engine.Memory * 0.75))
    $cpus = [math]::Max(1, $Engine.Cpus - 2)
    [IO.File]::WriteAllText((Join-Path $Folder 'sandbox/.env'), "REMY_MEMORY=${memory}g`nREMY_CPUS=$cpus`n")
    Write-Host "It may use $cpus of $($Engine.Cpus) processors and $memory of $($Engine.Memory) GB."
}

function Build-Image {
    $log = Join-Path $Folder 'build.log'
    Invoke-Docker compose --progress plain -f (Join-Path $Folder 'sandbox/compose.yaml') build runner *> $log
    if ($LASTEXITCODE -ne 0) {
        Get-Content $log -Tail 15 | ForEach-Object { Write-Host "  $_" }
        Quit "Remy's container couldn't be made. Check this PC's connection and free space, then run this again. The whole log is $log"
    }
}

function Join-Remy {
    Invoke-Once setup node src/setup.ts known
    if ($LASTEXITCODE -eq 0) { Write-Host 'This PC is already in Remy.'; return }
    if ($LASTEXITCODE -eq 3) {
        Stop-Runner
        Invoke-Once setup node src/setup.ts retire
        if ($LASTEXITCODE -ne 0) { Quit "Remy couldn't confirm removal and clear this PC's old task file records. Run setup again." }
    } elseif ($LASTEXITCODE -eq 4) {
        Quit "Local task file records remain. Run Remove Remy from this PC again before setup."
    } elseif ($LASTEXITCODE -ne 1) {
        Quit "Remy couldn't check this PC's sign-in. Check the connection and run setup again."
    }
    Write-Host 'The code is in Remy: open Devices, then Add a device. It works for ten minutes.'
    for (;;) {
        $code = Read-Host 'Code, like ABCD-EFGH-JKLM (empty to stop)'
        if (-not "$code".Trim()) { Quit 'Nothing was added. Run this again when you have a code.' }
        Invoke-Once setup node src/setup.ts join $Brain $Name "$code"
        if ($LASTEXITCODE -eq 0) { break }
        if ($LASTEXITCODE -ne 1) { Quit "Remy couldn't confirm that this PC's old task file records were cleared. Run setup again." }
    }
    Write-Host 'Added.'
    # One that is still running from before would go on with the old sign-in for a while.
    Stop-Runner
}

function Connect-Codex {
    Invoke-Codex login status *> $null
    if ($LASTEXITCODE -eq 0) { Write-Host 'Codex is already signed in.'; return }
    Write-Host 'Codex does the work, with your ChatGPT plan. The sign-in stays on this PC.'
    Write-Host 'First, in ChatGPT: Settings, Security, turn on device code sign-in for Codex. Then use the link and the code below.'
    Stop-Runner
    Invoke-Codex login --device-auth
    if ($LASTEXITCODE -ne 0) { Quit "Codex isn't signed in. Run this again to try once more. The rest is kept." }
}


Write-Host "Remy on this PC" -ForegroundColor White
if ($Do -ne 'setup' -and -not (Test-Path (Join-Path $Folder 'sandbox/compose.yaml'))) { Quit "Remy's coding isn't set up on this PC." }

if ($Do -eq 'check') {
    Start-Docker | Out-Null
    Start-Runner
    Write-Host ''
    Invoke-Check
    if ($LASTEXITCODE -ne 0) { Quit 'Something needs you. See the lines that say NO.' }
    Write-Host ''; Write-Host 'Everything works.' -ForegroundColor Green
    exit 0
}

if ($Do -eq 'remove') {
    Start-Docker | Out-Null
    Write-Host 'This stops the coding work on this PC and forgets its sign-ins. The working copies are kept.'
    if ((Read-Host 'Type REMOVE to go on') -cne 'REMOVE') { Quit 'Nothing was changed.' }
    Stop-Runner
    Invoke-Codex logout
    $codexLeft = $LASTEXITCODE -ne 0
    Invoke-Once setup node src/setup.ts forget
    if ($LASTEXITCODE -eq 4) {
        if ($codexLeft) { Quit "Remy signed out, but the Codex sign-in and some local task file records may remain. Run removal again." }
        Quit "Remy signed out, but some local task file records couldn't be cleared. Run removal again."
    }
    if ($LASTEXITCODE -ne 0) { Quit "The sign-ins couldn't be deleted. Run this again." }
    if ($codexLeft) { Quit "The Codex sign-in is still on this PC: it couldn't be deleted. Run this again." }
    Invoke-Compose down --remove-orphans
    if ($LASTEXITCODE -ne 0) { Quit "The sign-ins are gone, but Remy's containers couldn't be taken away. Restart Docker Desktop, then run this again." }
    Write-Host ''
    Write-Host 'Done. Take this PC away in Remy too: that ends its access there.' -ForegroundColor Green
    Write-Host 'To delete the working copies as well, with anything never pushed: docker volume rm remy-runner_data'
    exit 0
}

Step '1 of 6  Docker'
$engine = Start-Docker
Write-Host 'Docker is running.'

Step '2 of 6  The container (a few minutes the first time)'
New-Item -ItemType Directory -Force $Folder | Out-Null
Install-Files $engine
Build-Image

Step '3 of 6  Is it safe here? (before anything is signed in)'
Invoke-Once setup
if ($LASTEXITCODE -ne 0) { Quit "The container couldn't start. Restart Docker Desktop, then run this again." }
Invoke-Once runner node src/check.ts apart
if ($LASTEXITCODE -ne 0) { Quit "This PC can't keep agents away from the sign-ins, so nothing was signed in. Update Docker Desktop, then run this again." }

Step '4 of 6  Remy'
Join-Remy

Step '5 of 6  Codex'
Connect-Codex

Step '6 of 6  Start and check'
Start-Runner
Invoke-Check
if ($LASTEXITCODE -ne 0) { Quit 'It is set up, but something needs you. See the lines that say NO, then run this again.' }
Write-Host ''
Write-Host 'Ready. This PC now does coding work for Remy.' -ForegroundColor Green
Write-Host 'It works while the PC is awake and Docker Desktop is open. In Docker Desktop, Settings, General, turn on "Start Docker Desktop when you sign in".'
Write-Host "To check it later: `"$(Join-Path $Folder 'pc/Check Remy.cmd')`""
