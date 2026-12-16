# AgentDesk V0.6

AgentDesk 是一个 Windows 优先的多 CLI 编程控制台，支持本地任务编排、独立 Git 工作树、权限审批、成本追踪和手机远程操作。只用桌面端时无需云服务器。

Windows or Oracle Cloud can host the control daemon. Desktop and mobile share one web console. [Architecture](docs/ARCHITECTURE.md) · [Oracle Cloud deployment in Chinese and English](deploy/ubuntu24/README.md)

## V0.6 双节点与长期记忆

- **Windows 主控（默认）**　省略 `AGENTDESK_MODE` 或设置为 `local`，桌面端在 `127.0.0.1:4789` 启动主控。若需云端算力，配置 Relay 和云端 CLI 后，在 `/opt/agentdesk` 执行 `bash deploy/ubuntu24/install-worker.sh`。
- **24 小时云端主控**　`oci-phoenix` 负责派单、审批、记忆和定时任务。Windows 开机运行桌面端后，`local-win` 自动接入提供算力。关机不影响云端任务和手机访问。两种模式均可在「用量与节点」查看角色、探测模型，派单时可覆盖项目默认节点。
- **星穹长期记忆库**　SQLite FTS5 混合索引中日韩文字、英文和代码标识符，自动沉淀任务、审阅、产出物摘要与简报。用 `Ctrl+K` 搜索记忆，或在「长期记忆库」手动录入、置顶、归档和回填历史。「召回演练」可预览实际的 `<agentdesk_memory>` 提示块，不计入召回次数。
- **记忆范围**　派单只会召回当前项目和全局共享内容。选用算力节点执行时，召回片段会随提示发往该节点。项目管理可关闭自动沉淀和召回，单次派单、赛马、计划和定时任务也可单独关闭注入。全局共享内容对所有项目可见，请勿写入私有信息。

## Windows 快速开始

### 方式 A：直接下载 Windows 桌面客户端（推荐）

前往 [GitHub Releases](https://github.com/baikaiwen075-dot/agentdesk/releases/latest) 下载：
- `AgentDesk Setup *.exe`（标准 Windows 安装包，含快捷方式与卸载器）
- `AgentDesk *.exe`（绿色单文件便携版，免安装双击即用）

桌面客户端内置 Node 24 与 SQLite（无需单独启动命令行），自动读取 `%USERPROFILE%\.agentdesk\relay.env` 连接远程中继；点关闭按钮自动最小化到系统托盘释放窗口内存，右键托盘支持一键勾选 **「开机自动静默启动」**。

### 方式 B：从源码运行或自行打包

准备 Git、Node.js ≥ 22.19 和仓库指定的 pnpm 12.29.0。单独安装并登录要使用的 CLI 或 ACP 适配器，使对应可执行文件可从 PATH 访问。使用 Node 内置 SQLite。请在仓库根目录打开 PowerShell。

```powershell
pnpm install --frozen-lockfile
pnpm build
node .\apps\daemon\dist\cli.js
# 或直接启动/打包 Electron 桌面端：
pnpm desktop:start
pnpm desktop:dist:win
```

1. 打开 [本地控制台](http://127.0.0.1:4789)，本地连接的令牌留空。在“资产中心”点击“一键探测”检查提供方可用性。
2. 注册一个有初始提交的 Git 仓库，填写正确的默认分支。建议使用 `D:\ad-wt` 等短路径作为工作树根目录。
3. 通过“快速派单”创建任务，或在“计划工作室”拆分子任务、检查写入范围和依赖，再并行派发。
4. 核对权限请求后批准或拒绝。带变更的任务进入 `reviewing`，在“审阅与合并”检查差异、交叉审查并合并。合并成功进入 `completed`。

默认数据目录为 `%USERPROFILE%\.agentdesk`，包含 `agentdesk.db`、`assets` 和 `runtime`。可用 `--data-dir`、`--port`、`--web-dist` 覆盖路径和端口。保持守护进程绑定回环地址，本地 API 能执行项目命令。`Ctrl+C` 会停止运行中的代理并关闭隧道。

## 架构与数据流

默认 Windows 主控的数据流如下。启用云端主控后，桌面与手机均访问 Relay，Windows Worker 通过出站 WSS 接入。

```text
Desktop browser ── HTTP / WS ──► Windows daemon 127.0.0.1:4789
                                 ├── SQLite · Permission Gate · Cost Calculator
                                 ├── Git worktrees · ACP / headless CLI
                                 └── outbound WSS /ws/daemon ──┐
Mobile PWA ── HTTPS / WSS ─────────────────────────────────────► desk.example.com
                                                               └── Cloudflare Tunnel or Caddy ──► Relay 127.0.0.1:4790
```

| Location | Responsibility |
| --- | --- |
| `packages/shared` | Pure ESM types, Zod schemas, policy checks, and typed errors. Both nodes use the same versioned relay messages. |
| `providers/*.yaml` | Declarative ACP launch commands, headless alternatives, configuration targets, and account defaults. |
| `packages/git-worktree` · `packages/config-compiler` | Worktrees, shared rules, skills, MCP projection, private Git excludes, diff and merge. |
| `packages/acp-runtime` · `packages/core` | ACP over stdio, process-tree lifecycle, SQLite, plan dispatch, permission decisions and usage by provider, project and task. |
| `packages/relay-protocol` | Token hashing, strict frames and correlated HTTP-over-WS requests. |
| `apps/daemon` · `apps/relay` | Local HTTP/WS control, optional outbound bridge, authenticated remote proxy and static hosting. |
| `apps/desktop` | Electron 45 Windows shell hosting the daemon or worker, with tray approvals and native notifications in both modes. |
| `apps/web` | Star-Dome Cockpit, Mission Control, Plan Studio, Review & Merge, Schedules & Briefings, Asset Hub, Memory Vault, Telemetry & Nodes. Mobile approvals, monitoring and dispatch. |
| `deploy/ubuntu24` | Cloudflare Tunnel, optional Caddy, systemd, installer and OCI networking guide. |

## Providers

| Provider ID | L1 ACP executable | Rules file | MCP format |
| --- | --- | --- | --- |
| `antigravity-cli` | `agy acp` | `AGENTS.md` | `antigravity-json` |
| `claude-code` | `claude-agent-acp` | `CLAUDE.md` | `claude-json` |
| `codex` | `codex-acp` | `AGENTS.md` | `codex-toml` |
| `gemini-cli` | `gemini --acp` | `GEMINI.md` | `gemini-json` |
| `deepseek-harness` | `dsh --profile acp` | `AGENTS.md` | `dsh-cordis-yaml` |
| `muse-code` | `muse-code-acp` | `AGENTS.md` | `muse-json` |
| `codebuddy` | `codebuddy --acp`（腾讯 CodeBuddy Code / WorkBuddy） | `AGENTS.md` | `claude-json`（`.mcp.json`） |

Add an ACP provider with a uniquely named manifest in `providers/`. Commands and arguments are separate fields. The headless command receives the prompt as one final argument. MCP stdio servers declare an explicit environment map. Secret values use references such as `${secret:API_KEY}`.

新增提供方时可复制 [Codex 清单](providers/codex.yaml)，替换唯一的 `id`、显示名称、`acp`、`probe`、`configTargets` 和 `defaults`，按实际支持情况设置 `headless` 或 `null`，重启守护进程加载。密钥引用由守护进程读取 `AGENTDESK_SECRET_<名称>`。请勿把实际密钥写入清单或 Git。

Billing and privacy defaults describe the selected account profile. Set the Muse Contributor account override to `training_allowed`. The shared privacy check rejects dispatch from a `private` project if either the provider or the account permits training.

## Oracle Cloud 与手机审批

1. 按[双语部署指南](deploy/ubuntu24/README.md)准备 Ubuntu 24.04 LTS（ARM64/x64）和已安装锁定依赖的 `/opt/agentdesk`。以普通用户运行 `bash deploy/ubuntu24/install-relay.sh desk.example.com`，将域名换成自己的子域名。凭据只在首次安装时显示。
2. **推荐 Cloudflare Tunnel，零新增入站端口。** 若同机已有由控制台管理的 `cloudflared` 隧道，只需在 Zero Trust 添加一条 Public Hostname 规则 `desk.example.com → http://127.0.0.1:4790`。无需开放 80/443 或修改 `iptables`。没有 Cloudflare 时可在安装命令末尾加 `--caddy`，按提示配置 Caddy 自动 HTTPS 和 TCP 80/443 入站规则。
3. 把安装程序打印的 `AGENTDESK_RELAY_URL=wss://desk.example.com` 和 `AGENTDESK_RELAY_TOKEN` 保存到仅当前用户可读的 `%USERPROFILE%\.agentdesk\relay.env`。若启用 Cloudflare Access，再按指南填写 Service Token 的 ID 和 Secret。使用 Windows 主控时启动桌面端，或在仓库根目录运行下方命令。使用云端主控时跳到下节完成切换。

```powershell
node --env-file="$HOME\.agentdesk\relay.env" .\apps\daemon\dist\cli.js
```

4. 用手机访问 `https://desk.example.com/relay/health`，如启用 Access，先完成登录。确认 `daemonConnected` 为 `true` 后，在同一浏览器打开首次生成的 `https://desk.example.com/#token=<手机令牌>` 并添加到主屏幕。打开“审批”检查请求、目标文件和差异，再批准或拒绝。也可通过“任务”和“派单”查看进度或发起新任务。
5. 中继对 `/api/v1/*` 逐次校验 Bearer 令牌。`/ws` 验证手机身份后同步节点、任务、事件和审批。`POST /relay/pair` 可选的一次性配对只在本次服务运行期间有效。断线后守护进程自动重连，离线时请求返回 503。

**安全范围**　手机令牌具备完整 API 权限，浏览器会在本机保存它。只在可信设备上使用。中继和 TLS 终止方能接触明文请求，包含代码差异和任务信息。中继保存令牌哈希。需要撤销、轮换或排查超时时，见[运维与配对](deploy/ubuntu24/README.md#5-运维与配对)。

### 切换到 24 小时云端主控

在任务空闲时退出 Windows 主控。按[部署指南](deploy/ubuntu24/README.md)登录云端 CLI，在 Ubuntu 的 `/opt/agentdesk` 运行 `bash deploy/ubuntu24/install-cloud-control.sh`。脚本会重启 Relay 和云端主控。云端数据保存在 `/var/lib/agentdesk`，**不会自动迁移 Windows 数据**。

保留 Windows `relay.env` 中的 Relay 地址和原令牌，追加脚本首次输出的配置。若单独设置 `AGENTDESK_WORKER_TOKEN`，它优先于 `AGENTDESK_RELAY_TOKEN`。

```dotenv
AGENTDESK_MODE=cloud-worker
AGENTDESK_CLIENT_TOKEN=<脚本生成的桌面客户端令牌>
```

启动 `AgentDesk.exe`，确认 `/relay/health` 显示 `primaryNodeId=oci-phoenix` 且 `daemonConnected=true`。桌面端自动打开云端控制台，托盘同步云端审批。手机创建资料工作区时可点「填入默认云端目录」。仅 Windows 有 Git 仓库时，选 `local-win` 为默认执行节点，填写 Windows 仓库绝对路径，留空主控仓库路径。合并在 Windows 上执行。

## Development

Use Node.js 22.19+ and pnpm 12.29.0. From the repository root, run

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

`pnpm test:watch` runs Vitest in watch mode. Tests include temporary Git repositories, the mock ACP process, SQLite, local API, web state and a live relay tunnel. CI targets Windows and Ubuntu with Node.js 22 and 24.

## License

AgentDesk is released under the [MIT License](LICENSE). Provider CLIs and services have their own terms.
