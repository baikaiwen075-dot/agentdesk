# AgentDesk V0.7.5 · Windows Worker + PWA

## 中文

在 [Ubuntu 单进程云主控](../ubuntu24/README.md) 上运行控制台、调度与审批。Windows 只运行 Node Worker，Edge 或 Chrome 负责显示 PWA。Worker 约 35 MB，传统 Electron 桌面包约 522 MB。两者为参考体积，实际占用随构建和依赖变化，另需已有的 Node 和浏览器。此方案不启动 Electron，也不提供 Electron 托盘提醒。

### 准备与检查

使用当前用户的 PowerShell 5.1，在仓库根目录运行下列命令。需要 Node.js ≥ 22.19、仓库指定的 pnpm 和已登录的本地提供方 CLI。

```powershell
pnpm install --frozen-lockfile
pnpm build
```

用本机编辑器保存 UTF-8 文件 `%USERPROFILE%\.agentdesk\relay.env`，仅允许本人读取。已有云 Worker 配置可复用。不要把密钥放入命令行、日志或仓库。

- `AGENTDESK_RELAY_URL` 填 `wss://desk.example.com/ws/worker`，换成自己的域名。旧地址或裸域名走兼容路径 `/ws/daemon`。
- `AGENTDESK_WORKER_TOKEN` 填安装时取得的 Worker 明文令牌。未设置时使用原 `AGENTDESK_RELAY_TOKEN`。控制台使用另一枚客户端令牌。
- 启用 Cloudflare Access 时同时设置 `AGENTDESK_CF_ACCESS_CLIENT_ID` 和 `AGENTDESK_CF_ACCESS_CLIENT_SECRET`。浏览器仍需独立登录。
- 节点默认 `local-win`，可用 `AGENTDESK_WORKER_DATA_DIR` 指定专用目录。进程环境优先于文件，显式 CLI 参数优先。计划任务在安装时固定数据目录和节点。

```powershell
pnpm worker:start --check
pnpm worker:start
```

检查只验证本地配置。前台试运行后按 Ctrl+C 退出。安装前也请退出运行同一节点的 AgentDesk.exe。

### 登录自启和打开控制台

```powershell
.\deploy\windows\install-worker-task.ps1
Get-ScheduledTaskInfo -TaskName AgentDesk-CloudWorker
.\deploy\windows\open-pwa.ps1
```

安装器会先检查配置，再以当前用户注册并启动隐藏任务，失败后每分钟重试，最多 10 次。可指定 `-EnvFile`、`-NodeId`、`-TaskName`。日志位于 `%USERPROFILE%\.agentdesk\worker.log`，约 5 MB 时轮转一份。打开脚本支持 `-EnvFile`，仅传递站点源地址。在 PWA 的「连接设置」中输入桌面客户端令牌，在节点页确认 Windows 在线。

### 卸载

```powershell
.\deploy\windows\uninstall-worker-task.ps1
```

自定义任务名时加上相同的 `-TaskName`。脚本停止并注销该任务，按 PID 文件和进程命令行核对残留 Worker，保留数据、配置和日志。迁移仓库或更换目录前请先卸载。

## English

Use the [unified Ubuntu controller](../ubuntu24/README.md) with a Node Worker on Windows and an Edge or Chrome app window. Approximate sizes are 35 MB for the Worker and 522 MB for the traditional Electron package. Actual sizes vary. This setup requires an existing browser and Node installation and omits the Electron tray.

1. Install Node.js ≥ 22.19 and the pinned pnpm version. Sign in to your local provider CLIs. Run `pnpm install --frozen-lockfile` and `pnpm build` from the repository root in Windows PowerShell 5.1.
2. Save a private UTF-8 `%USERPROFILE%\.agentdesk\relay.env`. Set `AGENTDESK_RELAY_URL` to your WSS endpoint and `AGENTDESK_WORKER_TOKEN` to the worker credential. Existing `AGENTDESK_RELAY_TOKEN` and `/ws/daemon` remain supported. Supply both Access settings listed above when required. Keep credentials out of command arguments and logs.
3. Run `pnpm worker:start --check` for local validation. Optionally test with `pnpm worker:start`, then stop it with Ctrl+C. Exit any Electron worker for this node.
4. Run `.\deploy\windows\install-worker-task.ps1` as the current user. Optional flags are `-EnvFile`, `-NodeId` and `-TaskName`. It starts immediately and at sign-in, retries failures and rotates `worker.log` under `.agentdesk` at 5 MB.
5. Run `.\deploy\windows\open-pwa.ps1` and enter the separate desktop client token in connection settings. Only the origin is passed to the browser. Confirm the node is online.
6. Run `.\deploy\windows\uninstall-worker-task.ps1` with the same task name before moving the checkout. Configuration, logs and data remain on disk.
