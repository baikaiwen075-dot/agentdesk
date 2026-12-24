[CmdletBinding()]
param(
    [string]$EnvFile = (Join-Path $env:USERPROFILE '.agentdesk\relay.env'),
    [ValidateSet('local-win', 'oci-phoenix')][string]$NodeId = 'local-win',
    [ValidatePattern('^[\w .-]+$')][string]$TaskName = 'AgentDesk-CloudWorker',
    [switch]$RunWorker,
    [string]$NodePath,
    [string]$DataDir
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$cli = Join-Path $root 'apps\daemon\dist\worker-cli.js'
if (-not (Test-Path -LiteralPath $cli -PathType Leaf)) { throw '请先在项目根目录运行 pnpm build。' }
$EnvFile = (Resolve-Path -LiteralPath $EnvFile).Path
$env:PYTHONUTF8 = '1'
$env:FORCE_COLOR = '0'
$env:NO_COLOR = '1'
$env:LANG = 'en_US.UTF-8'
$env:LC_ALL = 'C.UTF-8'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$workerArgs = @($cli, '--env-file', $EnvFile, '--node-id', $NodeId)

if ($RunWorker) {
    $log = Join-Path $env:USERPROFILE '.agentdesk\worker.log'
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($log))
    $workerArgs += @('--data-dir', $DataDir)
    # Windows PowerShell represents native stderr as ErrorRecord objects.
    $ErrorActionPreference = 'Continue'
    & $NodePath @workerArgs 2>&1 | ForEach-Object {
        if ((Test-Path -LiteralPath $log) -and (Get-Item -LiteralPath $log).Length -ge 5MB) {
            Move-Item -LiteralPath $log -Destination ($log + '.1') -Force
        }
        Add-Content -LiteralPath $log -Encoding UTF8 -Value ([DateTime]::Now.ToString('s') + ' ' + $_.ToString())
    }
    exit $LASTEXITCODE
}

$NodePath = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$check = & $NodePath @workerArgs --check
if ($LASTEXITCODE -ne 0) { throw 'Worker 配置检查失败，未注册任务。' }
$DataDir = ($check | Where-Object { $_.StartsWith('数据目录 ') } | Select-Object -First 1) -replace '^数据目录 ', ''
if (-not $DataDir -or $DataDir -match '["\r\n]' -or $DataDir.EndsWith('\')) { throw '请使用独立的 Worker 数据目录。' }
if (Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue) {
    throw '已有同名任务。更新配置前请先卸载原任务。'
}
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$arguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -File "{0}" -RunWorker -NodePath "{1}" -EnvFile "{2}" -NodeId "{3}" -DataDir "{4}"' -f $PSCommandPath, $NodePath, $EnvFile, $NodeId, $DataDir
$action = New-ScheduledTaskAction -Execute (Join-Path $PSHOME 'powershell.exe') -Argument $arguments -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -Hidden -StartWhenAvailable -MultipleInstances IgnoreNew -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $TaskName -TaskPath '\' -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
Start-ScheduledTask -TaskName $TaskName -TaskPath '\'
Write-Host "已注册并启动 $TaskName，登录时将自动运行。"
