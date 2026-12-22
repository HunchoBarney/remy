# The command that Remy shows under Devices, Add a device, runs this on the PC: irm <the Brain>/pc | iex
# It fetches the runner from GitHub, starts its setup and leaves nothing else behind. REMY_BRAIN says which Brain the code is for.
& {
    $ErrorActionPreference = 'Stop'
    # Windows PowerShell draws its progress so slowly that it holds the download up.
    $ProgressPreference = 'SilentlyContinue'
    $from = if ($env:REMY_ZIP) { $env:REMY_ZIP } else { 'https://codeload.github.com/HunchoBarney/remy/zip/refs/heads/main' }
    $at = Join-Path ([IO.Path]::GetTempPath()) ('remy-' + [guid]::NewGuid())
    try {
        try {
            Write-Host 'Getting Remy...'
            [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
            New-Item -ItemType Directory $at | Out-Null
            Invoke-WebRequest -UseBasicParsing $from -OutFile (Join-Path $at 'remy.zip')
            Add-Type -AssemblyName System.IO.Compression.FileSystem
            $zip = [IO.Compression.ZipFile]::OpenRead((Join-Path $at 'remy.zip'))
            try {
                foreach ($entry in $zip.Entries) {
                    if ($entry.FullName -notmatch '^[^/]+/runner/((src|sandbox|pc)/.*[^/]|package\.json)$') { continue }
                    $to = Join-Path $at ('Runner/' + $Matches[1])
                    New-Item -ItemType Directory -Force (Split-Path -Parent $to) | Out-Null
                    [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $to)
                }
            } finally { $zip.Dispose() }
            if (-not (Test-Path (Join-Path $at 'Runner/pc/setup.ps1'))) { throw 'The setup is missing.' }
        } catch {
            Write-Host "Remy couldn't be downloaded. Check this PC's connection, then run the command again." -ForegroundColor Yellow
            Write-Host "  $($_.Exception.Message)"
            return
        }
        & (Get-Process -Id $PID).Path -NoProfile -ExecutionPolicy Bypass -File (Join-Path $at 'Runner/pc/setup.ps1')
    } finally { Remove-Item -Recurse -Force $at -ErrorAction SilentlyContinue }
}
