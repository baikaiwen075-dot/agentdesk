[CmdletBinding()]
param([string]$EnvFile = (Join-Path $env:USERPROFILE '.agentdesk\relay.env'))
$ErrorActionPreference = 'Stop'
$address = $null
foreach ($line in [IO.File]::ReadAllLines((Resolve-Path -LiteralPath $EnvFile).Path)) {
    if ($line -match '^\s*(?:export\s+)?AGENTDESK_RELAY_URL\s*=\s*(?:"([^"]+)"|''([^'']+)''|([^\s#]+))\s*(?:#.*)?$') {
        $address = $Matches[1] + $Matches[2] + $Matches[3]
    }
}
$uri = $null
if (-not [Uri]::TryCreate($address, [UriKind]::Absolute, [ref]$uri) -or $uri.UserInfo -or -not $uri.Host) {
    throw '请检查主控地址，地址中不能包含登录凭据。'
}
if ($uri.Scheme -in @('https', 'wss')) { $scheme = 'https' }
elseif ($uri.IsLoopback -and $uri.Scheme -in @('http', 'ws')) { $scheme = 'http' }
else { throw '远程控制台需要 HTTPS 或 WSS。' }
$origin = $scheme + '://' + $uri.Authority
foreach ($relative in @('Microsoft\Edge\Application\msedge.exe', 'Google\Chrome\Application\chrome.exe')) {
    foreach ($base in @([Environment]::GetFolderPath('ProgramFilesX86'), $env:ProgramFiles, $env:LOCALAPPDATA)) {
        if (-not $base) { continue }
        $browser = Join-Path $base $relative
        if (Test-Path -LiteralPath $browser -PathType Leaf) {
            Start-Process -FilePath $browser -ArgumentList ('--app=' + $origin)
            return
        }
    }
}
throw '未找到 Microsoft Edge 或 Google Chrome。'
