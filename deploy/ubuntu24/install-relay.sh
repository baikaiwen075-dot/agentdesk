#!/usr/bin/env bash
set +x
set -euo pipefail

fail() { printf '%s\n' "$*" >&2; exit 1; }
domain=${1:-desk.example.com}
mode=${2:-}
(( $# <= 2 )) && [[ -z $mode || $mode == --caddy ]] || fail 'Usage: install-relay.sh [hostname] [--caddy]'
[[ $domain =~ ^([a-zA-Z0-9-]+\.)+[a-zA-Z]{2,63}$ ]] || fail 'Pass a DNS hostname without scheme or path.'
(( EUID != 0 )) || fail 'Run as the checkout owner. Only system installation uses sudo.'
source /etc/os-release
[[ $ID == ubuntu && $VERSION_ID == 24.04 ]] || fail 'Ubuntu 24.04 LTS required.'
case "$(uname -m)" in
  aarch64|x86_64) ;;
  *) fail 'Expected ARM64 or x64.' ;;
esac

cd -- "$(dirname -- "$0")/../.."
[[ $(pwd -P) == /opt/agentdesk ]] || fail 'Place the trusted checkout in /opt/agentdesk (see README).'
check_node() {
  node -e 'const [major, minor] = process.versions.node.split(".").map(Number)
    if (major < 22 || (major === 22 && minor < 19)) process.exit(1)'
}
check_node || fail 'The build needs Node.js >= 22.19.'
PATH=/usr/local/bin:/usr/bin:/bin check_node || fail 'Install Node.js >= 22.19 in the system PATH for systemd.'
pnpm --version || fail 'Set up pnpm using the version pinned in package.json.'
[[ -f node_modules/typescript/bin/tsc ]] || fail 'Prepare workspace dependencies with the frozen lockfile first.'
umask 022
export PYTHONUTF8=1 FORCE_COLOR=0 NO_COLOR=1 LANG=en_US.UTF-8
pnpm --filter @agentdesk/shared --filter @agentdesk/relay-protocol \
  --filter @agentdesk/web --filter @agentdesk/relay run build
[[ -s apps/web/dist/index.html && -s apps/web/dist/manifest.webmanifest && -s apps/relay/dist/cli.js ]] \
  || fail 'Build output incomplete.'

unit=agentdesk-relay.service
env_file=/etc/agentdesk/relay.env
# Read only the two listener settings. Never evaluate relay.env or expose its credentials.
relay_origin() {
  sudo awk '
    /^[[:space:]]*RELAY_(HOST|PORT)[[:space:]]*=/ {
      key = $0
      sub(/[[:space:]]*=.*/, "", key)
      sub(/^[[:space:]]*/, "", key)
      sub(/^[^=]*=[[:space:]]*/, "")
      sub(/[[:space:]]*$/, "")
      if (/^".*"$/ || /^\047.*\047$/) $0 = substr($0, 2, length($0) - 2)
      if (key == "RELAY_HOST") host = $0
      else port = $0
    }
    END {
      if (host == "" || host == "0.0.0.0") host = "127.0.0.1"
      if (host == "::" || host == "[::]") host = "::1"
      if (port == "") port = "4790"
      if (port !~ /^[0-9]+$/ || port + 0 < 1 || port + 0 > 65535) exit 1
      if (host ~ /^\[[0-9a-fA-F:.]+\]$/) host = substr(host, 2, length(host) - 2)
      if (host ~ /:/ && host ~ /^[0-9a-fA-F:.]+$/) host = "[" host "]"
      else if (host !~ /^[a-zA-Z0-9._-]+$/) exit 1
      printf "http://%s:%d\n", host, port
    }
  ' "$1"
}
sudo true
sudo install -d -m 0700 -o root -g root /etc/agentdesk
if sudo test -e "$env_file"; then
  sudo chmod 0600 "$env_file"
  echo 'Existing relay.env retained. Credentials are displayed only on first install.'
else
  [[ -t 1 ]] || fail 'Use a private interactive terminal for the initial credential handoff.'
  umask 077
  read -r daemon client daemon_hash client_hash < <(node --input-type=module <<'NODE'
import { randomBytes, createHash } from 'node:crypto';
const tokens = [randomBytes(32), randomBytes(32)].map(bytes => bytes.toString('base64url'));
const hashes = tokens.map(token => createHash('sha256').update(token).digest('hex'));
process.stdout.write([...tokens, ...hashes].join(' ') + '\n');
NODE
  )
  # Noclobber prevents a concurrent installer from replacing working credentials.
  sudo bash -c 'umask 077; set -C; cat > /etc/agentdesk/relay.env' <<ENV
RELAY_HOST=127.0.0.1
RELAY_PORT=4790
RELAY_DAEMON_TOKEN_HASH=$daemon_hash
RELAY_CLIENT_TOKEN_HASHES=$client_hash
RELAY_RPC_TIMEOUT_MS=30000
ENV
  sudo chmod 0600 "$env_file"
  printf '\nKeep these private. Only SHA-256 digests were installed on the relay.\n'
  printf 'Mobile PWA  https://%s/#token=%s\n' "$domain" "$client"
  printf 'Windows relay.env (daemon only)\nAGENTDESK_RELAY_URL=wss://%s\nAGENTDESK_RELAY_TOKEN=%s\n\n' "$domain" "$daemon"
  unset daemon client
fi

origin=$(relay_origin "$env_file") || fail 'Cannot read a valid relay host and port from relay.env.'
sudo install -o root -g root -m 0644 "deploy/ubuntu24/$unit" "/etc/systemd/system/$unit"
sudo systemctl daemon-reload
sudo systemctl enable "$unit"
sudo systemctl restart "$unit"
node --input-type=module - "$origin" <<'NODE'
import { setTimeout as sleep } from 'node:timers/promises';
for (let i = 0; i < 20; i++) {
  try {
    const response = await fetch(process.argv[2] + '/relay/health', { signal: AbortSignal.timeout(1000), redirect: 'error' });
    if (response.ok && (await response.json()).ok) process.exit(0);
  } catch { /* systemd may still be starting Node */ }
  await sleep(500);
}
console.error('Relay health check failed. Inspect sudo journalctl -u agentdesk-relay -n 50');
process.exitCode = 1;
NODE
if [[ $mode != --caddy ]]; then
  cat <<GUIDE
Relay is up. Cloudflare Tunnel (recommended)
In Cloudflare Zero Trust, reuse the cloudflared tunnel on this host and add one Public Hostname (Published application) rule:
$domain -> $origin
Leave Path and HTTP Host Header empty. No inbound ports 80/443 or iptables changes are needed.
For locally managed tunnels see deploy/ubuntu24/cloudflared-config.yml.example.
For optional Cloudflare Access and Windows service token setup see deploy/ubuntu24/README.md.
GUIDE
  exit 0
fi

printf 'Merge deploy/ubuntu24/Caddyfile.example into /etc/caddy/Caddyfile for %s.\n' "$domain"
cat <<'GUIDE'
Relay is up. Configure Caddy and OCI ingress (TCP 80/443 only for this service).
Review INPUT first. These IPv4 commands are printed, never run automatically.
sudo iptables -L INPUT -n --line-numbers
sudo iptables -C INPUT -p tcp --dport 80 -m conntrack --ctstate NEW -j ACCEPT || sudo iptables -I INPUT 1 -p tcp --dport 80 -m conntrack --ctstate NEW -j ACCEPT
sudo iptables -C INPUT -p tcp --dport 443 -m conntrack --ctstate NEW -j ACCEPT || sudo iptables -I INPUT 1 -p tcp --dport 443 -m conntrack --ctstate NEW -j ACCEPT
sudo netfilter-persistent save
GUIDE
