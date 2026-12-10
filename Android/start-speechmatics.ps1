$previousKey = $env:SPEECHMATICS_API_KEY
$reverseJob = $null
try {
    if ([string]::IsNullOrWhiteSpace($previousKey)) {
        $secureKey = Read-Host 'Paste your Speechmatics API key and press Enter' -AsSecureString
        $env:SPEECHMATICS_API_KEY = [System.Net.NetworkCredential]::new('', $secureKey).Password.Trim()
    }
    if ([string]::IsNullOrWhiteSpace($env:SPEECHMATICS_API_KEY)) {
        throw 'Speechmatics API key is empty. Run this script again and enter the key.'
    }
    $serverPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'backend/server.mjs'
    $adb = Get-Command adb.exe -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1 -ExpandProperty Source
    if (-not $adb) {
        $sdkFolders = @($env:ANDROID_HOME, $env:ANDROID_SDK_ROOT)
        if ($env:LOCALAPPDATA) {
            $sdkFolders += Join-Path $env:LOCALAPPDATA 'Android/Sdk'
        }
        $adb = $sdkFolders | Where-Object { $_ } | ForEach-Object {
            Join-Path $_ 'platform-tools/adb.exe'
        } | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    }
    $port = 8765
    $validPort = -not $env:PORT -or [int]::TryParse($env:PORT, [ref]$port)
    if ($adb -and $validPort -and $port -ge 1 -and $port -le 65535) {
        $reverseJob = Start-Job -ArgumentList $adb, $port -ScriptBlock {
            param($adbPath, $serverPort)
            $endpoint = "tcp:$serverPort"
            while ($true) {
                $mappings = & $adbPath -d reverse --list 2>$null
                if ($LASTEXITCODE -eq 0 -and -not ($mappings -match "\s$endpoint\s+$endpoint$")) {
                    $null = & $adbPath -d reverse --no-rebind $endpoint $endpoint 2>$null
                }
                Start-Sleep -Seconds 3
            }
        }
    } elseif (-not $adb) {
        Write-Warning 'Android platform-tools (adb.exe) not found. Automatic USB port forwarding is unavailable.'
    }
    node $serverPath
    if ($LASTEXITCODE -ne 0) {
        throw "The backend exited with code $LASTEXITCODE."
    }
} finally {
    if ($reverseJob) {
        Remove-Job -Job $reverseJob -Force
    }
    $env:SPEECHMATICS_API_KEY = $previousKey
}
