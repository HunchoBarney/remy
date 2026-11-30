$ErrorActionPreference = 'Stop'
$version = '3.13.17'
$archive = "python-$version-embed-amd64.zip"
$expected = '9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38'
$zip = Join-Path $env:RUNNER_TEMP $archive
$dest = Join-Path $env:AGENT_TOOLSDIRECTORY "Python\$version\x64"

Invoke-WebRequest -UseBasicParsing -Uri "https://www.python.org/ftp/python/$version/$archive" -OutFile $zip
if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $expected) {
    throw "$archive failed SHA-256 verification."
}
Expand-Archive -LiteralPath $zip -DestinationPath $dest
& (Join-Path $dest 'python.exe') -I -B --version
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
New-Item -ItemType File -Path "$dest.complete" | Out-Null
