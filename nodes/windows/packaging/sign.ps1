param(
    [Parameter(Mandatory)][string]$SignTool,
    [Parameter(Mandatory)][string]$Dlib,
    [Parameter(Mandatory)][string]$Metadata,
    [Parameter(Mandatory)][string]$File
)
$ErrorActionPreference = "Continue"
$global:LASTEXITCODE = 1
& $SignTool sign /fd SHA256 /tr "http://timestamp.acs.microsoft.com" /td SHA256 /dlib $Dlib /dmdf $Metadata $File *> $null
if ($LASTEXITCODE -ne 0) { throw "Trusted Signing failed (SignTool exit $LASTEXITCODE)." }
$global:LASTEXITCODE = 1
& $SignTool verify /pa /v /tw $File *> $null
if ($LASTEXITCODE -ne 0) { throw "Authenticode verification failed (SignTool exit $LASTEXITCODE)." }
