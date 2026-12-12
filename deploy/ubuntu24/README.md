# AgentDesk Relay · Oracle Cloud Ubuntu 24.04 LTS

[English instructions](#english) · [返回项目首页](../../README.md)

## 中文部署指南

适用 OCI Ampere ARM64 和 AMD/Intel x64。示例域名 `desk.example.com` 请全部替换成自己的子域名。Windows 的 Git、SQLite 和 CLI 留在本机，Windows 只向云端发起 WSS 连接。云端可以读取经过中继的任务、diff 和审批信息，并能调用本地控制 API。**请把中继主机和手机令牌当作具备本机执行权限的凭据边界。** 选择 Cloudflare 代理模式时，Cloudflare 也会终止 TLS。

### 1. 准备 OCI 和域名

1. 给 Ubuntu 24.04 实例分配公网 IPv4，在 Cloudflare 新建 `A` 记录 `desk`。没有配置 IPv6 时不要添加 AAAA。默认推荐 **DNS only**，浏览器直接与 Caddy 建立 TLS。
2. 在 VCN 的安全列表或实例 NSG 放行入站 TCP 80、443。DNS only 的公网 IPv4 来源可用 `0.0.0.0/0`，SSH 仅允许自己的管理地址。保留 OCI 原有系统规则。不要开放 4789、4790 或 Windows 入站端口。[OCI 安全规则](https://docs.oracle.com/en-us/iaas/Content/Network/Concepts/securityrules.htm)
3. 以普通用户登录，准备系统级 Node.js ≥ 22.19（`/usr/bin` 或 `/usr/local/bin`）、仓库指定的 pnpm、Git、Caddy 2 和 `netfilter-persistent`。选择与 CPU 架构匹配的 Node。可参考 [Caddy 官方 Ubuntu 安装步骤](https://caddyserver.com/docs/install#debian-ubuntu-raspbian)。

### 2. 构建与安装

首次安装在专用目录创建可信副本。将 `REPOSITORY_URL` 换成自己的仓库地址。已有副本时从 `cd` 开始。不要在会记录终端内容的 CI 或共享会话中首次安装。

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

### 3. Ubuntu 防火墙与 Caddy

先检查 `sudo iptables -L INPUT -n --line-numbers`。安装脚本会打印以下 IPv4 命令，请先确认不会覆盖现有来源限制。自定义规则应将允许规则放在适当的拒绝规则之前。启用 IPv6 时也需配置独立的 IPv6 规则。不要清空现有防火墙。[OCI Ubuntu 防火墙说明](https://docs.oracle.com/en-us/iaas/Content/developer/apache-on-ubuntu/01oci-ubuntu-apache-summary.htm)

```bash
sudo iptables -C INPUT -p tcp --dport 80 -m conntrack --ctstate NEW -j ACCEPT || sudo iptables -I INPUT 1 -p tcp --dport 80 -m conntrack --ctstate NEW -j ACCEPT
sudo iptables -C INPUT -p tcp --dport 443 -m conntrack --ctstate NEW -j ACCEPT || sudo iptables -I INPUT 1 -p tcp --dport 443 -m conntrack --ctstate NEW -j ACCEPT
sudo netfilter-persistent save
```

用 `sudoedit /etc/caddy/Caddyfile` 合并 [示例站点块](Caddyfile.example)，保留其他站点。`reverse_proxy` 自动转发两条 WebSocket 路径，保留原始路径和 Authorization。[Caddy 反向代理](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)

| Cloudflare 模式 | Caddy 与证书 |
| --- | --- |
| **DNS only** 灰云 | 只改域名，保持 `tls` 行为注释。公网 80/443 可达后 Caddy 自动申请及续期受信任证书，例如 Let's Encrypt。[自动 HTTPS](https://caddyserver.com/docs/automatic-https) |
| **Proxied** 橙云 | 在 Cloudflare 创建匹配域名的 [Origin CA 证书](https://developers.cloudflare.com/ssl/origin-configuration/origin-ca/)，把 PEM 和私钥分别放在 `/etc/caddy/desk.pem`、`/etc/caddy/desk.key`，权限 `root:caddy 0640`。启用示例 `tls` 行，选择 [Full (strict)](https://developers.cloudflare.com/ssl/origin-configuration/ssl-modes/full-strict/)，开启 WebSockets，禁用 API 与配对缓存。建议把源站入站限制到 Cloudflare 网段。该证书仅用于回源，切回灰云前先换成公信证书。 |

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl enable --now caddy
sudo systemctl reload caddy
curl -fsS https://desk.example.com/relay/health
```

### 4. Windows 与手机

先在 Windows 按[本地快速开始](../../README.md)构建。在受保护的用户目录 `%USERPROFILE%\.agentdesk\relay.env` 保存脚本打印的两行，文件仅供当前用户读取。不要放进仓库、日志或截图。

```dotenv
AGENTDESK_RELAY_URL=wss://desk.example.com
AGENTDESK_RELAY_TOKEN=<首次安装输出的守护进程令牌>
```

从仓库根目录运行 PowerShell 命令。若原守护进程正运行，请先正常退出。

```powershell
node --env-file="$HOME\.agentdesk\relay.env" .\apps\daemon\dist\cli.js
```

确认 `/relay/health` 返回 `daemonConnected: true` 和在线节点。在可信手机浏览器通过 HTTPS 打开安装脚本给出的 `https://desk.example.com/#token=<手机令牌>`，可添加到主屏幕。网页会清除地址栏片段并在该浏览器本地保留访问令牌。独立 PWA 若没有共享浏览器存储，可在“连接设置”重新输入手机令牌。清空令牌保存可退出本机。审批前核对任务、命令、目标路径和 diff。设备丢失时务必按下文在服务器撤销令牌。

### 5. 运维与配对

- `sudo systemctl status agentdesk-relay`、`sudo journalctl -u agentdesk-relay -n 50` 可查看运行状态。健康端点公开协议版本和节点描述。API 的 401 表示手机凭据无效，503 表示本地节点离线或繁忙，504 表示超时。写请求超时后先查任务状态，避免重复提交。
- `RELAY_DAEMON_TOKEN_HASH` 是守护进程摘要，`RELAY_CLIENT_TOKEN_HASHES` 是逗号分隔的手机摘要。使用 `sudoedit /etc/agentdesk/relay.env` 删除丢失设备对应的摘要或替换泄露的摘要，再执行 `sudo systemctl restart agentdesk-relay`。轮换守护进程令牌后需同步更新 Windows 并重启守护进程。生成新令牌时在私密终端运行下方命令，只把第二行写入中继配置。
- 临时配对默认关闭。设置高熵 `RELAY_PAIRING_CODE` 后，手机可通过 HTTPS 向 `POST /relay/pair` 提交 JSON `{"pairingCode":"…","label":"phone"}`，返回的 `token` 仅交付一次。每分钟最多尝试 5 次，成功后当前进程立即作废配对码。配对产生的摘要仅保存在内存，重启前请从环境文件移除配对码，避免重启后再次启用。长期设备请使用独立的持久摘要。

```bash
node --input-type=module -e 'import {randomBytes,createHash} from "node:crypto"; const t=randomBytes(32).toString("base64url"); console.log(t); console.log(createHash("sha256").update(t).digest("hex"))'
```

## English

1. Use an OCI Ubuntu 24.04 ARM64 or x64 VM with public IPv4. Point the Cloudflare `desk` A record to it. Allow TCP 80 and 443 in the [OCI NSG or security list](https://docs.oracle.com/en-us/iaas/Content/Network/Concepts/securityrules.htm), restrict SSH to your administrative IP and leave both AgentDesk ports private. Keep OCI system rules intact.
2. Install Git, system-wide Node.js ≥ 22.19, the pnpm version pinned in `package.json`, Caddy 2 and netfilter-persistent. Use the [build commands above](#2-构建与安装) as the ordinary owner of a trusted, readable `/opt/agentdesk` checkout. Replace the repository URL and hostname. Run the installer in a private terminal. It builds the runtime and PWA, writes only SHA-256 hashes to root-only `/etc/agentdesk/relay.env` and starts the 512 MiB systemd service. Save the two credentials securely on first display. Later runs keep the hashes.
3. Review the IPv4 INPUT rules and the printed commands before applying them. Allow both ports ahead of the final reject, preserving source restrictions. Merge [the site block](Caddyfile.example) into `/etc/caddy/Caddyfile`. **DNS only** enables [automatic public HTTPS](https://caddyserver.com/docs/automatic-https). **Proxied** can use a matching [Origin CA certificate](https://developers.cloudflare.com/ssl/origin-configuration/origin-ca/) and key readable by Caddy, the uncommented `tls` line and [Full (strict)](https://developers.cloudflare.com/ssl/origin-configuration/ssl-modes/full-strict/). Enable WebSockets, bypass API caching and restrict origin access. Validate and reload Caddy using the commands above.
4. Build on Windows. Save the printed `AGENTDESK_RELAY_URL` and `AGENTDESK_RELAY_TOKEN` outside Git. Run `node --env-file="$HOME\.agentdesk\relay.env" .\apps\daemon\dist\cli.js`. Check `https://desk.example.com/relay/health` for an online daemon. Windows needs outbound WSS only. Open the printed HTTPS `#token=` link on a trusted phone, add it to the home screen and check the action, paths and diff before approving. The browser retains the token locally.
5. The client token grants **full daemon API access**, including task dispatch. Trust the relay host and each TLS terminator with this data. Revoke by removing its digest from `RELAY_CLIENT_TOKEN_HASHES` and restarting `agentdesk-relay`. For a new credential use the generator above privately, keeping the first line on the device and the second on the server. Optional `RELAY_PAIRING_CODE` allows a single `POST /relay/pair` per process. Remove it from the environment file before restart to prevent reuse. Paired clients are memory-only. For durable access add a separate hash. Inspect `sudo journalctl -u agentdesk-relay -n 50` on failure. Check task state before retrying timed-out writes.
