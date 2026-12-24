# AgentDesk 云主控与 Relay · Oracle Cloud Ubuntu 24.04 LTS

[English instructions](#english) · [返回项目首页](../../README.md)

## 中文部署指南

推荐使用 **Cloudflare Tunnel**。已有隧道时只需新增一条主机名规则，无需开放入站端口。没有 Cloudflare 的用户可选 **Caddy 自动 HTTPS**。下文用 `desk.example.com` 代表你的子域名。

默认由 Windows 主控，也可切换到下文的 24/7 云端主控。Windows 只向中继发起出站 WSS 连接。中继和 TLS 终止方（使用 Tunnel 时包括 Cloudflare）能读取任务、diff 和审批信息。**手机和桌面客户端令牌具有完整 API 权限，请只使用可信的中继和设备。**

### 1. 准备 Ubuntu

适用 OCI Ubuntu 24.04 LTS（Ampere ARM64 或 AMD/Intel x64）。以普通用户登录，准备 Git、与 CPU 架构匹配的系统级 Node.js ≥ 22.19（`/usr/bin` 或 `/usr/local/bin`）和 `package.json` 指定的 pnpm。保留 OCI 系统规则，SSH 仅允许自己的管理地址。两种方案都不要把 4789、4790 暴露到公网。

### 2. 构建与安装

先选择主控。Windows 主控使用下方的 `install-relay.sh`。**云主控**直接用下方的 `install-cloud-control.sh` 替换 Relay 安装命令，首次安装和升级均只运行一个安装器。两种方案共用第 3 节的代理配置。

首次安装在专用目录创建可信副本。将 `REPOSITORY_URL` 换成自己的仓库地址。已有副本时从 `cd` 开始。请使用私密且不记录输出的终端。下方命令默认选择方案 A，选方案 B 时在安装命令末尾加 `--caddy`。脚本只打印所选方案的发布步骤，不修改代理或防火墙。

```bash
sudo install -d -m 0755 -o "$USER" -g "$(id -gn)" /opt/agentdesk
git clone REPOSITORY_URL /opt/agentdesk
cd /opt/agentdesk
umask 022
node --version
pnpm --version
pnpm install --frozen-lockfile
bash deploy/ubuntu24/install-relay.sh desk.example.com
curl -fsS http://127.0.0.1:4790/relay/health
```

脚本用普通用户构建 shared、relay-protocol、web 和 relay，通过 sudo 安装并启动 [systemd 服务](agentdesk-relay.service)。服务使用动态低权限用户，内存上限 512 MiB，项目文件须可读。`/etc/agentdesk/relay.env` 归 root 所有，权限 0600，保存两种独立凭据的 SHA-256 摘要。初次生成时立即把终端中的手机链接和 Windows 片段转存到安全位置。重复运行会重建并重启服务，保留原有凭据。初次检查出现 `daemonConnected: false` 属正常现象。

### V0.7.5 单进程云主控与升级

先结束运行中的任务，退出 Windows 主控。以仓库所有者登录云端 CLI。将可信代码更新到 V0.7.5 后，在私密交互终端运行

```bash
cd /opt/agentdesk
pnpm install --frozen-lockfile
bash deploy/ubuntu24/install-cloud-control.sh
curl -fsS http://127.0.0.1:4790/relay/health
```

脚本停用本机 Relay 和 Worker，只启动 [主控服务](agentdesk-daemon.service)。它在 `127.0.0.1:4790` 提供 PWA、REST、浏览器 `/ws` 和 Worker `/ws/worker`，兼容 `/ws/daemon`。现有 Tunnel 或 Caddy 可继续指向此端口并保留公网 Host。健康页应返回 `primaryNodeId: "oci-phoenix"`、`daemonConnected: true`、`directMode: true`。云端数据保存在 `/var/lib/agentdesk`，工作树默认位于其 `tmp/ad-wt` 下。Windows 数据需另行迁移。

- 全新安装只显示一次 Worker、手机、桌面三份独立令牌。将 Worker 令牌存入 Windows 的 `AGENTDESK_WORKER_TOKEN`，手机和桌面分别在「连接设置」中使用各自的客户端令牌。
- 迁移时保留原 `relay.env` 备份和全部持久客户端摘要。已有 Worker 摘要会复用，否则复用原主控摘要，并单独显示一次新的桌面客户端令牌。旧 Windows URL 和 `AGENTDESK_RELAY_TOKEN` 可继续使用。Electron 用户设置 `AGENTDESK_MODE=cloud-worker` 和 `AGENTDESK_CLIENT_TOKEN`。也可使用 [Windows 纯 Node Worker 和 PWA](../windows/README.md)。
- 重跑会校验并保留 `/etc/agentdesk/daemon.env`（root:root 0600）中的摘要。云主控的撤销、轮换与配对使用该文件中的 `AGENTDESK_CLIENT_TOKEN_HASHES`、`AGENTDESK_WORKER_TOKEN_HASH`、`AGENTDESK_PAIRING_CODE`，修改后运行 `sudo systemctl restart agentdesk-daemon`。查看日志用 `sudo journalctl -u agentdesk-daemon -n 50`。

仅在 Windows 上有仓库时，在「项目管理」选择默认执行节点 `local-win`，填写 Windows 仓库路径并留空主控路径。控制台自动设置 `cloudRepoPath`、`initGit=false` 和主控占位路径。合并在 Windows 执行，产出物任务会回传文件并在云端归档。PWA 根据云端主控心跳显示连接状态。

### 可选 · 启用云端 Worker（默认 Windows 主控）

先按上节安装本机 Relay（默认监听 127.0.0.1:4790）。以拥有仓库的普通用户安装并登录云端 CLI，在 `/opt/agentdesk` 运行

```bash
bash deploy/ubuntu24/install-worker.sh
```

脚本构建工作区，保留 Windows 和手机凭据，首次追加独立的 Worker 摘要，重启两项服务并等待 `oci-phoenix online`。重启会中断正在运行的远程任务，请在空闲时安装。重复运行会复用凭据。摘要与明文不匹配时会停止，请恢复配套的 `worker.env`。

[systemd 在启动服务进程前读取环境文件](https://github.com/systemd/systemd/blob/v255/src/core/execute.c#L351-L419)。`/etc/agentdesk/worker.env` 保持 root:root 0600。Worker 以仓库所有者身份运行，使用该账户的 CLI 登录状态，工作目录数据保存在 `/var/lib/agentdesk-worker`，内存上限 2 GiB。只授权可信的用户和中继，云端任务可使用该账户的权限，并会收到任务上下文、角色规则、可移植技能文件和所需 MCP 密钥。

Windows 控制端连接后，在资产中心选择云端探测 Provider。Git 模式需先在云端准备独立仓库，再到项目设置填写并检测 Linux 绝对路径，合并只改变云端仓库。产出物模式会同步可见的任务文件，归档和记忆索引留在 Windows，本地 `references/` 资料不会自动上传。可在项目设置保存默认节点，派单时单独覆盖。

### 3. 发布中继

#### 方案 A（推荐）：Cloudflare Tunnel（零开放端口，可复用已有 `cloudflared` 隧道）

**同一台 Ubuntu 24.04 已运行由控制台管理的隧道时，只需添加一条 Public Hostname。** 在 Cloudflare Zero Trust 控制台选择已有隧道，打开 **Routes → Add route → Published application**（部分界面称为 Public Hostname），保存下列映射。子域名填 `desk`，选择自己的域名，服务类型选 HTTP，地址填 `127.0.0.1:4790`。

```text
desk.example.com -> http://127.0.0.1:4790
```

Path 和 HTTP Host Header 留空，保留公网 `Host` 和全部路径。同一条规则覆盖 PWA、`/api`、`/relay`、`/ws`、`/ws/daemon` 和直连模式的 `/ws/worker`。无需再装一个连接器、创建指向实例 IP 的 A 记录、开放入站 80/443 或修改 `iptables`。[Tunnel 仅主动向外连接](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/)。如果限制出站流量，检查连接器能否访问 Cloudflare 的 7844 端口。

- **没有隧道**时，先将域名接入 Cloudflare，按[控制台指南](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/)创建隧道，在中继所在主机安装并启动 `cloudflared`，连接成功后添加上面的规则。妥善保管连接器安装命令中的令牌。
- **本地管理隧道**时，参照 [cloudflared-config.yml.example](cloudflared-config.yml.example) 填写 UUID、凭据文件路径和域名。已有配置只需在末尾兜底规则前合并站点规则。使用默认配置路径时运行 `cloudflared tunnel ingress validate`，按[本地管理指南](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/create-local-tunnel/)为主机名配置隧道 DNS 并启动或重启连接器。
- 保持 [WebSockets](https://developers.cloudflare.com/network/websockets/) 开启。浏览器可通过 HTTPS 使用 HTTP/2，`cloudflared` 到本机 HTTP 服务保留默认 HTTP/1.1，[HTTP/2 回源需要 HTTPS](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/origin-parameters/)。中继每 25 秒发送 WebSocket ping。中继对 `/api`、`/ws`、`/relay` 及各自子路径返回 `Cache-Control: no-store`。若有自定义缓存规则，请让这些路径绕过缓存，避免覆盖[默认缓存行为](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/)。

**可选的 Cloudflare Access 登录保护**。为整个 `desk.example.com` 创建自托管 Access 应用，设置 **Allow** 策略，仅允许指定人员登录。为 Windows 守护进程创建独立的 [Service Token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)，另加一条 **Service Auth** 策略，只包含该令牌。保留默认的两个认证头，按第 4 节配置 Windows。Access 与 AgentDesk 各自验证身份，仍需保留守护进程和手机各自的 AgentDesk 令牌。

#### 方案 B（备选）：Caddy 自动 HTTPS

Windows 主控不用 Cloudflare 时运行 `bash deploy/ubuntu24/install-relay.sh desk.example.com --caddy`。为实例分配公网 IPv4，在自己的 DNS 服务商处把 `desk` 的 A 记录指向实例，未配置 IPv6 时不要添加 AAAA。安装 [Caddy 2](https://caddyserver.com/docs/install#debian-ubuntu-raspbian) 和 `netfilter-persistent`。仅此方案需要在 [OCI 安全列表或 NSG](https://docs.oracle.com/en-us/iaas/Content/Network/Concepts/securityrules.htm) 和主机防火墙放行入站 TCP 80、443。

先检查 `sudo iptables -L INPUT -n --line-numbers`。安装脚本会打印以下 IPv4 命令，请先确认不会覆盖现有来源限制。自定义规则应将允许规则放在适当的拒绝规则之前。启用 IPv6 时也需配置独立的 IPv6 规则。不要清空现有防火墙。[OCI Ubuntu 防火墙说明](https://docs.oracle.com/en-us/iaas/Content/developer/apache-on-ubuntu/01oci-ubuntu-apache-summary.htm)

```bash
sudo iptables -C INPUT -p tcp --dport 80 -m conntrack --ctstate NEW -j ACCEPT || sudo iptables -I INPUT 1 -p tcp --dport 80 -m conntrack --ctstate NEW -j ACCEPT
sudo iptables -C INPUT -p tcp --dport 443 -m conntrack --ctstate NEW -j ACCEPT || sudo iptables -I INPUT 1 -p tcp --dport 443 -m conntrack --ctstate NEW -j ACCEPT
sudo netfilter-persistent save
```

用 `sudoedit /etc/caddy/Caddyfile` 合并 [示例站点块](Caddyfile.example)，保留其他站点。`reverse_proxy` 自动转发两条 WebSocket 路径，保留原始路径和 Authorization。[Caddy 反向代理](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)

| DNS 模式 | Caddy 与证书 |
| --- | --- |
| 普通 DNS 或 **DNS only** | 只改域名，保持 `tls` 行为注释。公网 80/443 可达后 Caddy 自动申请及续期受信任证书，例如 Let's Encrypt。[自动 HTTPS](https://caddyserver.com/docs/automatic-https) |
| **Proxied** 橙云 | 在 Cloudflare 创建匹配域名的 [Origin CA 证书](https://developers.cloudflare.com/ssl/origin-configuration/origin-ca/)，把 PEM 和私钥分别放在 `/etc/caddy/desk.pem`、`/etc/caddy/desk.key`，权限 `root:caddy 0640`。启用示例 `tls` 行，选择 [Full (strict)](https://developers.cloudflare.com/ssl/origin-configuration/ssl-modes/full-strict/)，开启 WebSockets，禁用 API 与配对缓存。建议把源站入站限制到 Cloudflare 网段。该证书仅用于回源，切回灰云前先换成公信证书。 |

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl enable --now caddy
sudo systemctl reload caddy
curl -fsS https://desk.example.com/relay/health
```

### 4. Windows 与手机

本节的 Windows 主控命令适用于独立 Relay。云主控请按 [Windows Worker 指南](../windows/README.md) 连接。

先在 Windows 按[本地快速开始](../../README.md)构建。在受保护的用户目录 `%USERPROFILE%\.agentdesk\relay.env` 保存脚本打印的两行，文件仅供当前用户读取。不要放进仓库、日志或截图。

```dotenv
AGENTDESK_RELAY_URL=wss://desk.example.com
AGENTDESK_RELAY_TOKEN=<首次安装输出的守护进程令牌>
```

仅启用 Cloudflare Access 时，在同一文件中追加以下两行。两项必须同时设置，值不能留空、包含空白或换行。未启用时省略两行。请勿将 Service Token 放入手机、仓库或 Ubuntu 的 `relay.env`。

```dotenv
AGENTDESK_CF_ACCESS_CLIENT_ID=<Service Token 的 Client ID>
AGENTDESK_CF_ACCESS_CLIENT_SECRET=<Service Token 的 Client Secret>
```

守护进程会在每次向 `/ws/daemon` 建立 WSS 连接时发送 `CF-Access-Client-Id` 和 `CF-Access-Client-Secret`，无需人工登录。轮换 Service Token 后更新该文件并重启守护进程。

从仓库根目录运行 PowerShell 命令。若原守护进程正运行，请先正常退出。

```powershell
node --env-file="$HOME\.agentdesk\relay.env" .\apps\daemon\dist\cli.js
```

在可信手机浏览器访问 `https://desk.example.com/relay/health`，启用 Access 时先完成 Zero Trust 登录。确认返回 `daemonConnected: true` 和在线节点后，在同一浏览器打开安装脚本给出的 `https://desk.example.com/#token=<手机令牌>`，可添加到主屏幕。网页会清除地址栏片段并在该浏览器本地保留访问令牌。独立 PWA 若没有共享浏览器存储，可在“连接设置”重新输入手机令牌。清空令牌保存可退出本机。审批前核对任务、命令、目标路径和 diff。设备丢失时务必按下文在服务器撤销令牌。

### 5. 独立 Relay 运维与配对

- `sudo systemctl status agentdesk-relay`、`sudo journalctl -u agentdesk-relay -n 50` 可查看运行状态。健康端点公开协议版本和节点描述。API 的 401 表示手机凭据无效，503 表示主控离线或繁忙，504 表示超时。写请求超时后先查任务状态，避免重复提交。
- `RELAY_DAEMON_TOKEN_HASH`、`RELAY_WORKER_TOKEN_HASH` 分别对应主控和 Worker，`RELAY_CLIENT_TOKEN_HASHES` 是逗号分隔的客户端摘要。使用 `sudoedit /etc/agentdesk/relay.env` 删除丢失设备对应的摘要或替换泄露的摘要，再执行 `sudo systemctl restart agentdesk-relay`。轮换节点令牌后需同步更新并重启对应节点。生成新令牌时在私密终端运行下方命令，只把第二行写入中继配置。
- 临时配对默认关闭。设置高熵 `RELAY_PAIRING_CODE` 后，手机可通过 HTTPS 向 `POST /relay/pair` 提交 JSON `{"pairingCode":"…","label":"phone"}`，返回的 `token` 仅交付一次。每分钟最多尝试 5 次，成功后当前进程立即作废配对码。配对产生的摘要仅保存在内存，重启前请从环境文件移除配对码，避免重启后再次启用。长期设备请使用独立的持久摘要。

```bash
node --input-type=module -e 'import {randomBytes,createHash} from "node:crypto"; const t=randomBytes(32).toString("base64url"); console.log(t); console.log(createHash("sha256").update(t).digest("hex"))'
```

## English

### Install on Ubuntu 24.04 LTS

Use an OCI ARM64 or x64 VM. Keep SSH restricted to your administrative IP and ports 4789 and 4790 private. Install Git, system-wide Node.js ≥ 22.19 and the pnpm version pinned in `package.json`. Run the [build and install commands](#2-构建与安装) as the ordinary owner of a trusted, readable `/opt/agentdesk` checkout. Replace the repository URL and hostname. Choose one of the installer modes below.

Use a private terminal. The installer builds the relay and PWA, stores only SHA-256 digests of the two tokens in root-only `/etc/agentdesk/relay.env` (0600) and starts the 512 MiB [systemd service](agentdesk-relay.service). Save the credentials securely on first display. Later runs keep them. Check `curl -fsS http://127.0.0.1:4790/relay/health`. Expect `daemonConnected: false` until Windows connects. The selected mode changes the printed instructions only. Configure the proxy yourself.

### V0.7.5 unified cloud control and upgrades

For cloud control, skip the standalone relay installer in every section. Finish active jobs, exit the Windows daemon and update your trusted checkout. Run these commands as the checkout owner in a private interactive terminal.

```bash
cd /opt/agentdesk
pnpm install --frozen-lockfile
bash deploy/ubuntu24/install-cloud-control.sh
curl -fsS http://127.0.0.1:4790/relay/health
```

The installer disables both older services. One [daemon](agentdesk-daemon.service) serves the PWA, API, browser WebSocket and incoming workers at `127.0.0.1:4790`. Keep your proxy there and preserve Host. Check for `primaryNodeId: "oci-phoenix"`, `daemonConnected: true` and `directMode: true`. Cloud state lives in `/var/lib/agentdesk`. Windows state stays on Windows.

Fresh installs display separate worker, phone and desktop credentials once. Migration keeps `relay.env` as a backup and retains existing client hashes. It reuses the worker hash when present, otherwise it reuses the former daemon hash and issues a new desktop client token. Reruns validate and retain the hashes in root-owned `/etc/agentdesk/daemon.env` (0600). To revoke credentials edit `AGENTDESK_CLIENT_TOKEN_HASHES` or `AGENTDESK_WORKER_TOKEN_HASH` there and restart `agentdesk-daemon`.

Use the [Windows Node Worker and PWA](../windows/README.md) or start Electron in `cloud-worker` mode. Existing `/ws/daemon` connections and `AGENTDESK_RELAY_TOKEN` still work alongside the new `/ws/worker` endpoint.

For Windows-only Git projects, select `local-win` as the default execution node, enter the Windows repository path and leave the primary path blank. The console supplies `cloudRepoPath`, `initGit=false` and a placeholder `repoPath` on the primary. Git merges stay on Windows. Folder outputs return to the cloud for archival. The PWA connection indicator follows the control daemon's heartbeat.

### Optional OCI worker (default Windows control)

After installing the local relay on 127.0.0.1:4790, install and authenticate the provider CLIs as the checkout owner. From `/opt/agentdesk` run `bash deploy/ubuntu24/install-worker.sh` while idle. This builds the workspace, preserves existing daemon and mobile credentials, provisions a separate worker token, restarts both units and waits for `oci-phoenix online`. Reruns reuse the same credentials. Systemd reads the root-only `worker.env` before starting the service as the checkout owner with a 2 GiB memory limit and state in `/var/lib/agentdesk-worker`.

Trust the relay and worker with task context, portable profile assets and selected MCP secrets. Probe the cloud providers in Asset Hub. For Git tasks, prepare a separate cloud checkout and verify its absolute Linux path in Project Settings. Merges affect that checkout only. Folder tasks copy visible outputs back to Windows for local preview, archive and memory indexing. Local reference directories stay on Windows.

### Option A (recommended) · Cloudflare Tunnel

For Windows control only, install the standalone relay with the command below. For cloud control, go directly to the hostname configuration.

```bash
bash deploy/ubuntu24/install-relay.sh desk.example.com
```

**Already running a dashboard-managed `cloudflared` tunnel on this Ubuntu host?** Reuse it. In Cloudflare Zero Trust select the tunnel, then **Routes → Add route → Published application** (Public Hostname). Add one rule covering all paths.

```text
desk.example.com -> http://127.0.0.1:4790
```

Select HTTP and leave Path and HTTP Host Header blank to preserve the public hostname. This covers the PWA, API and both WebSockets. [Tunnel connects outbound](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/). No public origin IP, inbound 80/443, OCI ingress or `iptables` changes are needed. With restricted egress, check that the connector can reach Cloudflare on port 7844.

- For a new tunnel, add your domain to Cloudflare, [create the tunnel and install the connector](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/) on the relay host, then add the same rule. Keep the connector token private.
- For a locally managed tunnel, adapt [the ingress example](cloudflared-config.yml.example) with your UUID, credentials path and hostname. Merge the route before the final catch-all in an existing config. With the default config path, run `cloudflared tunnel ingress validate`, [route DNS to the tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/create-local-tunnel/) and start or restart the connector.
- Enable [WebSockets](https://developers.cloudflare.com/network/websockets/). The relay pings every 25 seconds. Browser HTTPS can use HTTP/2. Keep HTTP/1.1 for the local HTTP service because [HTTP/2 to origin requires HTTPS](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/origin-parameters/). The relay returns `Cache-Control: no-store` under `/api`, `/ws` and `/relay`. Exclude those paths and their descendants from custom cache rules that override [origin directives](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/).

**Optional Cloudflare Access.** Protect the entire hostname with a self-hosted Access application. Add an **Allow** policy for authorized people and a **Service Auth** policy limited to a dedicated Windows daemon [Service Token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/). Keep the default two authentication headers. Access supplements both AgentDesk tokens.

### Option B · Caddy automatic HTTPS without Cloudflare

```bash
bash deploy/ubuntu24/install-relay.sh desk.example.com --caddy
```

Point your DNS A record at the VM's public IPv4 address. Install [Caddy 2](https://caddyserver.com/docs/install#debian-ubuntu-raspbian) and `netfilter-persistent`. Only this option requires inbound TCP 80 and 443 in the [OCI NSG or security list](https://docs.oracle.com/en-us/iaas/Content/Network/Concepts/securityrules.htm) and Ubuntu firewall. Review the printed IPv4 commands before applying them. Preserve existing restrictions and configure IPv6 separately if used. Merge [the site block](Caddyfile.example) into `/etc/caddy/Caddyfile`, replace the domain and leave `tls` commented for [automatic public HTTPS](https://caddyserver.com/docs/automatic-https). Validate, enable and reload Caddy with the commands above.

### Connect Windows and your phone

Build on Windows and save the two printed daemon settings in `%USERPROFILE%\.agentdesk\relay.env`, readable only by your account. Add the last two lines **only for Cloudflare Access**. Both values must be present and contain no whitespace. Keep them off phones, the relay and Git.

```dotenv
AGENTDESK_RELAY_URL=wss://desk.example.com
AGENTDESK_RELAY_TOKEN=<daemon-token>
AGENTDESK_CF_ACCESS_CLIENT_ID=<service-token-client-id>
AGENTDESK_CF_ACCESS_CLIENT_SECRET=<service-token-client-secret>
```

From the Windows repository root, start the daemon with `node --env-file="$HOME\.agentdesk\relay.env" .\apps\daemon\dist\cli.js`. Windows only needs outbound WSS. When configured, each daemon upgrade sends `CF-Access-Client-Id` and `CF-Access-Client-Secret` automatically. Restart the daemon after rotating credentials.

Visit `https://desk.example.com/relay/health` on a trusted phone, sign in to Access if enabled and confirm `daemonConnected: true`. In that browser, open the printed HTTPS `#token=` link, add it to the home screen and check the action, paths and diff before approving. The browser retains the token locally.

### Operations and pairing

The client token grants **full daemon API access**, including task dispatch. Trust the relay host and each TLS terminator with this data. Revoke by removing its digest from `RELAY_CLIENT_TOKEN_HASHES` and restarting `agentdesk-relay`. For a new credential use the generator above privately, keeping the first line on the device and the second on the server. Optional `RELAY_PAIRING_CODE` allows a single `POST /relay/pair` per process. Remove it from the environment file before restart to prevent reuse. Paired clients are memory-only. For durable access add a separate hash. Inspect `sudo journalctl -u agentdesk-relay -n 50` on failure. Check task state before retrying timed-out writes.
