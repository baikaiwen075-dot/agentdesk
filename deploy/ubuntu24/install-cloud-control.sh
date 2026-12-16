#!/usr/bin/env bash
set +x
set -euo pipefail
fail() { printf '%s\n' "$*" >&2; exit 1; }
(( EUID != 0 )) || fail 'Run as the non-root checkout owner.'
source /etc/os-release
[[ $ID == ubuntu && $VERSION_ID == 24.04 ]] || fail 'Ubuntu 24.04 LTS required.'
case "$(uname -m)" in
  aarch64|x86_64) ;;
  *) fail 'Expected ARM64 or x64.' ;;
esac
cd -- "$(dirname -- "$0")/../.."
[[ $(pwd -P) == /opt/agentdesk && -O . ]] || fail 'Use your own checkout in /opt/agentdesk.'
owner=$(id -un)
home=$(getent passwd "$owner" | cut -d: -f6)
[[ $owner =~ ^[a-zA-Z_][a-zA-Z0-9_-]*$ && $home =~ ^/[a-zA-Z0-9_./-]+$ ]] || fail 'Unsupported owner or home path.'
export PYTHONUTF8=1 FORCE_COLOR=0 NO_COLOR=1 LANG=en_US.UTF-8
check_node() {
  node -e 'const [major, minor] = process.versions.node.split(".").map(Number)
    if (major < 22 || (major === 22 && minor < 19)) process.exit(1)'
}
check_node || fail 'Node.js >= 22.19 required.'
PATH=/usr/local/bin:/usr/bin:/bin check_node || fail 'Install Node.js >= 22.19 in the system PATH.'
PATH="$home/.local/bin:$home/.npm-global/bin:/usr/local/bin:/usr/bin:/bin" check_node || fail 'Check the daemon Node.js version.'
pnpm --version || fail 'Install the pinned pnpm version.'
sudo true
sudo test -f /etc/agentdesk/relay.env || fail 'Run install-relay.sh first.'
if ! sudo test -e /etc/agentdesk/daemon.env; then
  [[ -t 1 ]] || fail 'Use a private interactive terminal for the initial credential handoff.'
fi
umask 022
[[ -f node_modules/typescript/bin/tsc ]] || pnpm install --frozen-lockfile
pnpm run build
[[ -s apps/daemon/dist/cli.js && -s apps/relay/dist/cli.js && -s apps/web/dist/index.html ]] || fail 'Build output incomplete.'

# Share the worker installer's directory lock. Never source env files or put tokens in argv.
sudo /usr/bin/python3 -I - <<'PY'
import fcntl, hashlib, os, re, secrets, stat, sys, tempfile
from pathlib import Path

base = Path('/etc/agentdesk')
relay = base / 'relay.env'
daemon = base / 'daemon.env'
directory = os.open(base, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
fcntl.flock(directory, fcntl.LOCK_EX)
metadata = os.fstat(directory)
if metadata.st_uid != 0 or metadata.st_mode & 0o022:
    raise SystemExit('Unsafe /etc/agentdesk ownership or permissions')

def read(path, optional=False):
    try:
        info = path.lstat()
    except FileNotFoundError:
        if optional:
            return None
        raise SystemExit('Missing relay.env. Run install-relay.sh first.')
    if info.st_uid != 0 or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise SystemExit('Unsafe environment file: ' + path.name)
    return path.read_bytes().decode('utf-8')

def pattern(key):
    return re.compile(r'^[ \t]*' + key + r'[ \t]*=([^\n]*)', re.M)

def setting(data, key, default=None):
    matches = pattern(key).findall(data)
    if not matches:
        return default
    if len(matches) != 1:
        raise SystemExit('Duplicate setting: ' + key)
    value = matches[0].strip()
    if len(value) >= 2 and value[0] in "\"'" and value.endswith(value[0]):
        value = value[1:-1]
    return value

def put(data, key, value):
    line = key + '=' + value
    updated, count = pattern(key).subn(lambda _: line, data)
    if count:
        return updated
    return data + ('' if data.endswith('\n') else '\n') + line + '\n'

def digest(token):
    return hashlib.sha256(token.encode()).hexdigest()

def stage(path, data):
    with path.open('xb') as output:
        os.fchown(output.fileno(), 0, 0)
        os.fchmod(output.fileno(), 0o600)
        output.write(data.encode('utf-8'))
        output.flush()
        os.fsync(output.fileno())

data = read(relay)
control = read(daemon, optional=True)
worker = read(base / 'worker.env', optional=True)
primary = setting(data, 'RELAY_PRIMARY_NODE_ID', 'local-win')
daemon_hash = setting(data, 'RELAY_DAEMON_TOKEN_HASH')
worker_hash = setting(data, 'RELAY_WORKER_TOKEN_HASH')
clients = [item.strip() for item in setting(data, 'RELAY_CLIENT_TOKEN_HASHES', '').split(',') if item.strip()]
if any(value and not re.fullmatch('[a-fA-F0-9]{64}', value) for value in [daemon_hash, worker_hash, *clients]):
    raise SystemExit('Invalid relay token hash. Existing files unchanged.')
if setting(data, 'RELAY_HOST', '127.0.0.1') not in ('127.0.0.1', '0.0.0.0') or setting(data, 'RELAY_PORT', '4790') != '4790':
    raise SystemExit('This installer requires the relay on 127.0.0.1:4790.')

if primary == 'oci-phoenix' and control is not None:
    token = setting(control, 'AGENTDESK_RELAY_TOKEN')
    if not token or not daemon_hash or digest(token) != daemon_hash.lower():
        raise SystemExit('Daemon token mismatch. Restore the matching daemon.env. Existing files unchanged.')
    if not worker_hash or worker_hash.lower() == daemon_hash.lower():
        raise SystemExit('Missing or invalid Windows worker hash. Existing files unchanged.')
    for path in (relay, daemon):
        os.chown(path, 0, 0)
        os.chmod(path, 0o600)
    print('Cloud control already configured. Credentials retained.')
elif primary == 'local-win' and control is None:
    if not sys.stdout.isatty():
        raise SystemExit('Use a private interactive terminal for the initial credential handoff.')
    cloud_daemon_token = secrets.token_urlsafe(32)
    desktop_client_token = secrets.token_urlsafe(32)
    windows_token = None if daemon_hash else secrets.token_urlsafe(32)
    clients.append(digest(desktop_client_token))
    data = put(data, 'RELAY_PRIMARY_NODE_ID', 'oci-phoenix')
    data = put(data, 'RELAY_WORKER_TOKEN_HASH', daemon_hash or digest(windows_token))
    data = put(data, 'RELAY_DAEMON_TOKEN_HASH', digest(cloud_daemon_token))
    data = put(data, 'RELAY_CLIENT_TOKEN_HASHES', ','.join(clients))
    control = ('AGENTDESK_NODE_ID=oci-phoenix\nAGENTDESK_RELAY_URL=ws://127.0.0.1:4790\n'
               'AGENTDESK_RELAY_TOKEN=' + cloud_daemon_token + '\n')

    # Stage both files before changing either. Switch the relay last, after its daemon token is durable.
    with tempfile.TemporaryDirectory(dir=base) as temp:
        staged_relay = Path(temp) / relay.name
        staged_daemon = Path(temp) / daemon.name
        stage(staged_relay, data)
        stage(staged_daemon, control)
        os.replace(staged_daemon, daemon)
        try:
            os.fsync(directory)
            os.replace(staged_relay, relay)
        except OSError:
            daemon.unlink()
            raise
        os.fsync(directory)

    if worker is not None:
        print('Former OCI worker.env retained. Its token is no longer used by the relay.')
    print(r'Save these settings now in %USERPROFILE%\.agentdesk\relay.env. They will not be shown again.')
    if windows_token:
        print('Keep AGENTDESK_RELAY_URL and set this new local-win worker token:')
        print('AGENTDESK_RELAY_TOKEN=' + windows_token)
    else:
        print('The local-win worker reuses your existing AGENTDESK_RELAY_URL and AGENTDESK_RELAY_TOKEN.')
    print('AGENTDESK_MODE=cloud-worker')
    print('AGENTDESK_CLIENT_TOKEN=' + desktop_client_token)
else:
    raise SystemExit('Inconsistent primary and daemon.env. Restore the matching configuration. Existing files unchanged.')
PY

if sudo systemctl cat agentdesk-worker.service >/dev/null 2>&1; then
  sudo systemctl disable --now agentdesk-worker.service
fi
unit=agentdesk-daemon.service
sudo install -o root -g root -m 0644 deploy/ubuntu24/agentdesk-relay.service /etc/systemd/system/
sed -e "s|@OWNER@|$owner|g" -e "s|@HOME@|$home|g" "deploy/ubuntu24/$unit" |
  sudo install -o root -g root -m 0644 /dev/stdin "/etc/systemd/system/$unit"
sudo systemctl daemon-reload
sudo systemctl enable agentdesk-relay.service "$unit"
sudo systemctl restart agentdesk-relay.service
sudo systemctl restart "$unit"
node --input-type=module <<'NODE'
import { setTimeout as sleep } from 'node:timers/promises';
for (let attempt = 0; attempt < 60; attempt++) {
  try {
    const response = await fetch('http://127.0.0.1:4790/relay/health', {
      signal: AbortSignal.timeout(1000), redirect: 'error',
    });
    const health = await response.json();
    if (response.ok && health.primaryNodeId === 'oci-phoenix' && health.daemonConnected === true) {
      console.log('oci-phoenix control online');
      process.exit(0);
    }
  } catch { /* services starting */ }
  await sleep(1000);
}
console.error('Cloud control offline. Inspect sudo journalctl -u agentdesk-relay -u agentdesk-daemon -n 50');
process.exitCode = 1;
NODE
