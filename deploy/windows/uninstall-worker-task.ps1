[CmdletBinding()]
param([ValidatePattern('^[\w .-]+$')][string]$TaskName = 'AgentDesk-CloudWorker')
$ErrorActionPreference = 'Stop'
$task = Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue
if (-not $task) { Write-Host '未找到该计划任务。'; return }
$installer = Join-Path $PSScriptRoot 'install-worker-task.ps1'
$action = $task.Actions[0]
$pattern = '-File "' + [regex]::Escape($installer) + '" -RunWorker -NodePath "([^"]+)" -EnvFile "([^"]+)" -NodeId "([\w-]+)" -DataDir "([^"]+)"$'
if ($task.Actions.Count -ne 1 -or $action.Arguments -notmatch $pattern) {
    throw '任务不属于此 AgentDesk 安装，已取消卸载。'
}
$node = $Matches[1]
$envFile = $Matches[2]
$nodeId = $Matches[3]
$dataDir = $Matches[4]
$pidFile = Join-Path $dataDir 'worker.pid'
$cli = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\apps\daemon\dist\worker-cli.js'))
Stop-ScheduledTask -TaskName $TaskName -TaskPath '\'
Unregister-ScheduledTask -TaskName $TaskName -TaskPath '\' -Confirm:$false

# Only reap a leftover matching the lock and the exact arguments of this task.
if (Test-Path -LiteralPath $pidFile -PathType Leaf) {
    $workerId = 0
    $saved = (Get-Content -LiteralPath $pidFile -Raw).Trim()
    if ([int]::TryParse($saved, [ref]$workerId) -and $workerId -gt 0) {
        $candidate = Get-CimInstance Win32_Process -Filter "ProcessId = $workerId"
        $expected = '"?' + [regex]::Escape($cli) + '"? --env-file "?' + [regex]::Escape($envFile) + '"? --node-id ' + [regex]::Escape($nodeId) + ' --data-dir "?' + [regex]::Escape($dataDir) + '"?$'
        if ($candidate -and $candidate.ExecutablePath -eq $node -and $candidate.Name -eq 'node.exe' -and $candidate.CommandLine -match $expected) {
            $process = Get-Process -Id $workerId -ErrorAction SilentlyContinue
            if ($process -and $process.Path -eq $node -and [Math]::Abs(($process.StartTime - $candidate.CreationDate).TotalMilliseconds) -lt 1) {
                & "$env:SystemRoot\System32\taskkill.exe" /PID $workerId /T /F | Out-Null
            }
        }
        if (-not (Get-Process -Id $workerId -ErrorAction SilentlyContinue)) {
            if ((Get-Content -LiteralPath $pidFile -Raw -ErrorAction SilentlyContinue) -eq $saved) {
                Remove-Item -LiteralPath $pidFile
            }
        } else {
            Write-Warning '进程仍在运行，已保留 PID 文件，请核对进程身份。'
        }
    }
}
Write-Host "已注销 $TaskName，保留配置、日志和数据目录。"
