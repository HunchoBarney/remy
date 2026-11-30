<#
Builds RemySetup-<version>.exe, the per-user Windows beta installer (no UAC, nothing in Program Files).

Every input is pinned: the embeddable CPython zip and Inno Setup by SHA-256, every Python package by the
hashes in uv.lock (uv pip install --require-hashes), and the Vosk wake-word model by its zip's SHA-256 and a
SHA-256 for each file (remy_windows/voice/vosk-model.sha256). The build fails if any test or end-to-end
module lands in the bundle (packaging/check_bundle.py), and it writes BUNDLE.sha256 with a hash for every file
it ships. Trusted Signing is opt-in via REMY_SIGNING_PROFILE (see README.md).

  powershell -NoProfile -ExecutionPolicy Bypass -File packaging\build.ps1 [-Channel beta|dev] [-Iscc <ISCC.exe>]
#>
param(
    [ValidateSet("beta", "dev")][string]$Channel = "beta",
    [string]$Iscc = $(if ($env:REMY_ISCC) { $env:REMY_ISCC } else { "$env:LOCALAPPDATA\Programs\Inno Setup 7\ISCC.exe" }),
    [string]$Cache = $(if ($env:REMY_BUILD_CACHE) { $env:REMY_BUILD_CACHE } else { "$env:LOCALAPPDATA\Remy-build-cache" })
)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$PythonVersion = "3.13.17"
$PythonZip = "python-$PythonVersion-embed-amd64.zip"
$PythonUrl = "https://www.python.org/ftp/python/$PythonVersion/$PythonZip"
$PythonSha256 = "9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38"
$IsccVersion = "7.1.1"
$ModelName = "vosk-model-small-en-us-0.15"

$Root = Split-Path -Parent $PSScriptRoot
$Build = Join-Path $Root "build"
$App = Join-Path $Build "app"
$Model = Join-Path $Build "model\$ModelName"
$Dist = Join-Path $Root "dist"

function Step($text) { Write-Host "== $text" }
function Run($exe, [string[]]$arguments) {
    & $exe @arguments
    if ($LASTEXITCODE -ne 0) { throw "$exe failed ($LASTEXITCODE)" }
}
function Sha256($path) { (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLowerInvariant() }

$Version = (Select-String -Path (Join-Path $Root "pyproject.toml") -Pattern '^version = "([0-9]+\.[0-9]+\.[0-9]+)"').Matches[0].Groups[1].Value
$Commit = (Run git @("-C", $Root, "rev-parse", "HEAD")).Trim()
$Tag = "win-v$Version"
$TagRef = "refs/tags/$Tag"

if ($Channel -eq "beta") {
    if (Run git @("-C", $Root, "status", "--porcelain", "--untracked-files=all")) {
        throw "A Windows release build requires a clean Git worktree. Commit or remove the changes, or use -Channel dev for local testing."
    }
    $Changelog = Join-Path $Root "CHANGELOG.md"
    $Heading = '^## ' + [regex]::Escape($Version) + ' - \d{4}-\d{2}-\d{2}$'
    if (-not (Test-Path -LiteralPath $Changelog -PathType Leaf) -or
        -not (Select-String -LiteralPath $Changelog -Pattern $Heading -Quiet)) {
        throw "CHANGELOG.md needs a release entry for ${Version}: ## $Version - YYYY-MM-DD."
    }

    git -C $Root show-ref --verify --quiet $TagRef
    if ($LASTEXITCODE -eq 0) {
        $LocalCommit = Run git @("-C", $Root, "rev-parse", "$TagRef^{commit}")
        if ($LocalCommit -ne $Commit) { throw "Local tag $Tag already points to $LocalCommit, not $Commit. Use a new Windows version." }
    } elseif ($LASTEXITCODE -ne 1) {
        throw "Couldn't check local tag $Tag."
    }

    $RemoteTags = @{}
    foreach ($Line in (Run git @("-C", $Root, "ls-remote", "--tags", "origin", $TagRef, "$TagRef^{}"))) {
        $Hash, $Ref = $Line -split "`t", 2
        $RemoteTags[$Ref] = $Hash
    }
    if ($RemoteTags.ContainsKey($TagRef)) {
        $RemoteCommit = $RemoteTags["$TagRef^{}"]
        if (-not $RemoteCommit) { $RemoteCommit = $RemoteTags[$TagRef] }
        if ($RemoteCommit -ne $Commit) { throw "Origin tag $Tag already points to $RemoteCommit, not $Commit. Use a new Windows version." }
    }
}

Step "Remy for Windows $Version ($Channel, $Commit)"

$Signing = -not [string]::IsNullOrWhiteSpace($env:REMY_SIGNING_PROFILE)
if ($Signing) {
    if ($env:REMY_SIGNING_ENDPOINT -notmatch '^https://[a-z0-9]+\.codesigning\.azure\.net/?$' -or
        $env:REMY_SIGNING_ACCOUNT -notmatch '^[a-zA-Z0-9-]+$' -or
        $env:REMY_SIGNING_PROFILE -notmatch '^[a-zA-Z0-9-]+$') {
        throw "Set REMY_SIGNING_ENDPOINT, REMY_SIGNING_ACCOUNT and REMY_SIGNING_PROFILE to the public Azure signing profile settings."
    }
    if (-not $env:REMY_SIGNING_DLIB -or -not (Test-Path -LiteralPath $env:REMY_SIGNING_DLIB -PathType Leaf)) {
        throw "Set REMY_SIGNING_DLIB to the Azure.CodeSigning.Dlib.dll path."
    }
    $SignTool = (Get-Command signtool.exe -CommandType Application).Source
    $Dlib = (Resolve-Path -LiteralPath $env:REMY_SIGNING_DLIB).Path
    $SignScript = Join-Path $PSScriptRoot "sign.ps1"
} else {
    Step "unsigned build (no REMY_SIGNING_PROFILE)"
}

if (-not (Test-Path $Iscc)) { throw "Inno Setup $IsccVersion's ISCC.exe isn't at $Iscc (set -Iscc or REMY_ISCC)." }
# Inno Setup 7.1.1 from innosetup-7.1.1-x64.exe (SHA-256 8a5a6711c3766a6e5fb74f280ba0e3551e719ce94538d901fdbd1f8f9920b3f0,
# signed by Pyrsys B.V.); its compiler and the stubs it checks with their .issig files.
$IsccPins = @{ "ISCC.exe" = "e0f9f1dc32032650c6629f6dee41eb6d20ba140e4e3c07c25d8a24f9ba781644"; "ISCmplr.dll" = "7bf5943088e20ab95863a640d99c0234cf98e57850af82cdb465589f994d87de" }
foreach ($name in $IsccPins.Keys) {
    if ((Sha256 (Join-Path (Split-Path $Iscc) $name)) -ne $IsccPins[$name]) { throw "$name isn't Inno Setup $IsccVersion's (SHA-256 pin)." }
}

Remove-Item -Recurse -Force $Build -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $App, (Split-Path $Model), $Dist, $Cache | Out-Null

Step "Python $PythonVersion (embeddable, pinned)"
$zip = Join-Path $Cache $PythonZip
if (-not (Test-Path $zip)) { Invoke-WebRequest -Uri $PythonUrl -OutFile $zip -UseBasicParsing }
if ((Sha256 $zip) -ne $PythonSha256) { throw "$PythonZip doesn't match its SHA-256 pin." }
Expand-Archive -LiteralPath $zip -DestinationPath $App
Copy-Item (Join-Path $App "pythonw.exe") (Join-Path $App "Remy.exe")
Set-Content -LiteralPath (Join-Path $App "python313._pth") -Encoding ascii -Value @("python313.zip", ".", "Lib\site-packages", "import site")

Step "Packages from uv.lock (hashes required, wheels only)"
$requirements = Join-Path $Build "requirements.txt"
Push-Location $Root
try {
    Run uv @("export", "--frozen", "--no-dev", "--no-emit-project", "--no-emit-package", "srt", "--format", "requirements-txt",
             "-o", $requirements)
    Run uv @("pip", "install", "--target", (Join-Path $App "Lib\site-packages"), "--python-version", "3.13",
             "--python-platform", "x86_64-pc-windows-msvc", "--require-hashes", "--no-deps", "--only-binary", ":all:",
             "--no-cache", "-r", $requirements)
} finally { Pop-Location }
# vosk's srt is published only as an sdist. It's one pure-Python module, so the build takes srt.py out of the
# sdist uv.lock pins (by its SHA-256) instead of building it with an unpinned setuptools.
$lock = Get-Content -Raw -LiteralPath (Join-Path $Root "uv.lock")
$srt = [regex]::Match($lock, 'name = "srt"\r?\nversion = "([^"]+)"[\s\S]*?sdist = \{ url = "([^"]+)", hash = "sha256:([0-9a-f]{64})"')
if (-not $srt.Success) { throw "uv.lock has no pinned srt sdist." }
$srtArchive = Join-Path $Cache "srt-$($srt.Groups[1].Value).tar.gz"
if (-not (Test-Path $srtArchive)) { Invoke-WebRequest -Uri $srt.Groups[2].Value -OutFile $srtArchive -UseBasicParsing }
if ((Sha256 $srtArchive) -ne $srt.Groups[3].Value) { throw "The srt sdist doesn't match uv.lock's SHA-256." }
$srtDir = Join-Path $Build "srt"
New-Item -ItemType Directory -Force $srtDir | Out-Null
Run (Join-Path $env:SystemRoot "System32/tar.exe") @("-xzf", $srtArchive, "-C", $srtDir)
Copy-Item (Join-Path $srtDir "srt-$($srt.Groups[1].Value)\srt.py") (Join-Path $App "Lib\site-packages\srt.py")

Step "remy_windows"
if ($Channel -eq "beta") {
    $Source = Join-Path $Build "source.zip"
    Run git @("-C", $Root, "archive", "--format=zip", "--output=$Source", $Commit, "remy_windows")
    Expand-Archive -LiteralPath $Source -DestinationPath $App
} else {
    robocopy (Join-Path $Root "remy_windows") (Join-Path $App "remy_windows") /E /XD __pycache__ /XF *.pyc /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "robocopy failed ($LASTEXITCODE)" }
    $global:LASTEXITCODE = 0
}
Set-Content -LiteralPath (Join-Path $App "remy_windows\build_info.py") -Encoding ascii -Value @(
    '"""Stamped by packaging/build.ps1."""', "", ('VERSION = "' + $Version + '"'), ('CHANNEL = "' + $Channel + '"'),
    ('COMMIT = "' + $Commit + '"'))

$Python = Join-Path $App "python.exe"
Step "Brand images and Remy.exe's icon (from the pinned mark, with the pinned Python)"
$Brand = Join-Path $Build "brand"
Run $Python @("-I", "-B", (Join-Path $PSScriptRoot "brand_assets.py"), "images", $Brand)
Run $Python @("-I", "-B", (Join-Path $PSScriptRoot "brand_assets.py"), "exe-icon", (Join-Path $App "Remy.exe"),
             (Join-Path $Brand "remy.ico"))

if ($Signing) {
    $Metadata = Join-Path $Build "signing.json"
    @{
        Endpoint = $env:REMY_SIGNING_ENDPOINT
        CodeSigningAccountName = $env:REMY_SIGNING_ACCOUNT
        CertificateProfileName = $env:REMY_SIGNING_PROFILE
    } | ConvertTo-Json | Set-Content -LiteralPath $Metadata -Encoding ascii
    Step "Sign and verify Remy.exe"
    & $SignScript -SignTool $SignTool -Dlib $Dlib -Metadata $Metadata -File (Join-Path $App "Remy.exe")
}

Step "Wake-word model (pinned zip and files)"
$env:REMY_VOSK_MODEL = Join-Path $Cache $ModelName
Run $Python @("-I", "-B", "-m", "remy_windows", "voice-fetch")
Remove-Item Env:REMY_VOSK_MODEL
Copy-Item -Recurse (Join-Path $Cache $ModelName) $Model

Step "Bundle check: no tests, and everything imports"
Run $Python @("-I", "-B", (Join-Path $PSScriptRoot "check_bundle.py"), "--strip-wheel-tests", (Join-Path $App "Lib/site-packages"))
Run $Python @("-I", "-B", "-c", "import remy_windows.app, remy_windows.devicelink, remy_windows.voice.run, remy_windows.voice.voice, PySide6.QtWidgets, vosk, aiortc, livekit, sounddevice, numpy, cryptography, win32cred, pywinauto; print('imports ok')")
Run $Python @("-I", "-B", (Join-Path $PSScriptRoot "check_bundle.py"), $App, $Model)

Step "BUNDLE.sha256"
$lines = Get-ChildItem -LiteralPath $App -Recurse -File | Sort-Object FullName | ForEach-Object {
    "$(Sha256 $_.FullName)  $($_.FullName.Substring($App.Length + 1).Replace('\', '/'))"
}
Set-Content -LiteralPath (Join-Path $App "BUNDLE.sha256") -Encoding ascii -Value $lines

Step "Inno Setup $IsccVersion"
$Output = $Dist
$CompilerOptions = @("--no-ide-signtools")
if ($Signing) {
    $Output = Join-Path $Build "signed"
    New-Item -ItemType Directory $Output | Out-Null
    $Quoted = @($SignScript, $SignTool, $Dlib, $Metadata) | ForEach-Object { '$q' + $_.Replace('$', '$$') + '$q' }
    $WindowsPowerShell = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
    $SignCommand = '$q' + $WindowsPowerShell.Replace('$', '$$') + '$q -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' +
        $Quoted[0] + ' -SignTool ' + $Quoted[1] + ' -Dlib ' + $Quoted[2] + ' -Metadata ' + $Quoted[3] + ' -File $f'
    $CompilerOptions += @("/DTrustedSigning", "--signtool=remy-trusted-signing=$SignCommand")
}
Run $Iscc ($CompilerOptions + @("/Q", "/DAppVersion=$Version", "/DSourceDir=$App", "/DModelDir=$Model", "/DModelName=$ModelName",
            "/DBrandDir=$Brand", "/O$Output", (Join-Path $PSScriptRoot "remy.iss")))
$setup = Join-Path $Dist "RemySetup-$Version.exe"
if ($Signing) {
    Move-Item -LiteralPath (Join-Path $Output "RemySetup-$Version.exe") -Destination $setup -Force
}
$item = Get-Item $setup
Write-Host ""
Write-Host "Installer: $setup"
Write-Host "SHA-256:   $(Sha256 $setup)"
Write-Host "Size:      $($item.Length) bytes"
Write-Host "Minimum:   Windows 10 version 2004 (build 19041), 64-bit"
if ($Channel -eq "beta") {
    Write-Host ""
    Write-Host "If not already tagged, run:"
    Write-Host "  git tag -a $Tag $Commit -m `"Remy for Windows $Version`""
    Write-Host "  git push origin $TagRef"
}
