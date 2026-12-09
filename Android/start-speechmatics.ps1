$previousKey = $env:SPEECHMATICS_API_KEY
try {
    if ([string]::IsNullOrWhiteSpace($previousKey)) {
        $secureKey = Read-Host 'Paste your Speechmatics API key and press Enter' -AsSecureString
        $env:SPEECHMATICS_API_KEY = [System.Net.NetworkCredential]::new('', $secureKey).Password.Trim()
    }
    if ([string]::IsNullOrWhiteSpace($env:SPEECHMATICS_API_KEY)) {
        throw 'Speechmatics API key is empty. Run this script again and enter the key.'
    }
    node (Join-Path $PSScriptRoot 'backend/server.mjs')
    if ($LASTEXITCODE -ne 0) {
        throw "The backend exited with code $LASTEXITCODE."
    }
} finally {
    $env:SPEECHMATICS_API_KEY = $previousKey
}
