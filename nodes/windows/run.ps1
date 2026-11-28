# Run Remy's Windows node on this PC, from this folder.
#   .\run.ps1 -FakeDemo                                 a scripted session against the local fake brain
#   .\run.ps1 -Brain wss://<brain host>/v1/node         connect to a brain (staging until multi-device is live)
param([string]$Brain, [switch]$FakeDemo, [string]$Name = "Karanvir's PC")
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
if (-not (Get-Command uv -ErrorAction SilentlyContinue)) { throw "Install uv first: winget install astral-sh.uv" }
uv sync --locked --no-dev
if ($FakeDemo) { uv run --locked --no-dev python -m remy_windows fake-demo; exit $LASTEXITCODE }
if (-not $Brain) { throw "Pass -Brain wss://<brain host>/v1/node." }
uv run --locked --no-dev python -m remy_windows run --brain $Brain --name $Name
exit $LASTEXITCODE
