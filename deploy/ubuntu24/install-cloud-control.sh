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
interactive=0
if [[ -t 1 ]]; then interactive=1; fi
umask 022
[[ -f node_modules/typescript/bin/tsc ]] || pnpm install --frozen-lockfile
pnpm run build
[[ -s apps/daemon/dist/cli.js && -s apps/web/dist/index.html ]] || fail 'Build output incomplete.'

# Share the worker installer's directory lock. Never source env files or put tokens in argv.
sudo /usr/bin/python3 -I - "$interactive" <<'PY'
import fcntl, hashlib, os, re, secrets, stat, sys, tempfile
from pathlib import Path

base = Path('/etc/agentdesk')
relay = base / 'relay.env'
daemon = base / 'daemon.env'
base.mkdir(mode=0o700, exist_ok=True)
directory = os.open(base, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
fcntl.flock(directory, fcntl.LOCK_EX)
metadata = os.fstat(directory)
if metadata.st_uid != 0 or metadata.st_mode & 0o022:
    raise SystemExit('Unsafe /etc/agentdesk ownership or permissions')

def read(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != 0
            or info.st_gid != 0 or stat.S_IMODE(info.st_mode) != 0o600):
        raise SystemExit('Expected a regular root:root 0600 file: ' + path.name)
    return path.read_text(encoding='utf-8-sig')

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

def digest(token):
    return hashlib.sha256(token.encode()).hexdigest()

def stage(path, data):
    with path.open('xb') as output:
        os.fchown(output.fileno(), 0, 0)
        os.fchmod(output.fileno(), 0o600)
        output.write(data.encode('utf-8'))
        output.flush()
        os.fsync(output.fileno())

def hashes(data, key):
    return [value.strip().lower() for value in setting(data, key, '').split(',') if value.strip()]

handoff = {}
def generate(label):
    if sys.argv[1] != '1' or not sys.stdout.isatty():
        raise SystemExit('Use a private interactive terminal for the initial credential handoff.')
    handoff[label] = secrets.token_urlsafe(32)
    return digest(handoff[label])

control = read(daemon)
if control is not None and setting(control, 'AGENTDESK_PUBLIC_ACCESS') == '1':
    worker = setting(control, 'AGENTDESK_WORKER_TOKEN_HASH', '').lower()
    clients = hashes(control, 'AGENTDESK_CLIENT_TOKEN_HASHES')
else:
    data = read(relay)
    if data is not None:
        clients = hashes(data, 'RELAY_CLIENT_TOKEN_HASHES')
        worker = setting(data, 'RELAY_WORKER_TOKEN_HASH')
        if worker is None:
            worker = setting(data, 'RELAY_DAEMON_TOKEN_HASH', '')
            clients.append(generate('AGENTDESK_CLIENT_TOKEN'))
        worker = worker.lower()
    elif control is None:
        worker = generate('AGENTDESK_WORKER_TOKEN')
        clients = [generate('Phone client token'), generate('AGENTDESK_CLIENT_TOKEN')]
    else:
        raise SystemExit('Cannot migrate daemon.env without its original relay.env.')

if not clients or worker in clients or not all(re.fullmatch('[a-f0-9]{64}', h) for h in [worker, *clients]):
    raise SystemExit('Invalid or overlapping credential digests. Existing files unchanged.')

# Retain unrelated daemon settings. No outbound tunnel or plaintext listener credentials.
settings = {
    'AGENTDESK_NODE_ID': 'oci-phoenix',
    'AGENTDESK_HOST': '127.0.0.1',
    'AGENTDESK_PORT': '4790',
    'AGENTDESK_PUBLIC_ACCESS': '1',
    'AGENTDESK_WORKER_TOKEN_HASH': worker,
    'AGENTDESK_CLIENT_TOKEN_HASHES': ','.join(clients),
}
retired = {'AGENTDESK_RELAY_URL', 'AGENTDESK_RELAY_TOKEN', 'AGENTDESK_WORKER_TOKEN',
           'AGENTDESK_CF_ACCESS_CLIENT_ID', 'AGENTDESK_CF_ACCESS_CLIENT_SECRET'}
lines = [line for line in (control or '').splitlines()
         if line.partition('=')[0].strip() not in retired.union(settings)]
lines.extend(key + '=' + value for key, value in settings.items())
updated = '\n'.join(lines) + '\n'
if updated != control:
    with tempfile.TemporaryDirectory(dir=base) as temp:
        staged = Path(temp) / daemon.name
        stage(staged, updated)
        os.replace(staged, daemon)
        os.fsync(directory)
if handoff:
    print('Store these new credentials securely. They will not be shown again.')
    for label, token in handoff.items():
        print(label + '=' + token)
else:
    print('Existing worker and client credentials retained.')
PY

for old in agentdesk-worker.service agentdesk-relay.service; do
  if sudo systemctl cat "$old" >/dev/null 2>&1; then
    sudo systemctl disable --now "$old"
  fi
done
unit=agentdesk-daemon.service
sed -e "s|@OWNER@|$owner|g" -e "s|@HOME@|$home|g" "deploy/ubuntu24/$unit" |
  sudo install -o root -g root -m 0644 /dev/stdin "/etc/systemd/system/$unit"
sudo systemctl daemon-reload
sudo systemctl enable "$unit"
sudo systemctl restart "$unit"
node --input-type=module <<'NODE'
import { setTimeout as sleep } from 'node:timers/promises';
for (let attempt = 0; attempt < 60; attempt++) {
  try {
    const response = await fetch('http://127.0.0.1:4790/relay/health', {
      signal: AbortSignal.timeout(1000), redirect: 'error',
    });
    const health = await response.json();
    if (response.ok && health.primaryNodeId === 'oci-phoenix' && health.daemonConnected === true && health.directMode === true) {
      console.log('oci-phoenix control online');
      process.exit(0);
    }
  } catch { /* services starting */ }
  await sleep(1000);
}
console.error('Cloud control offline. Inspect sudo journalctl -u agentdesk-daemon -n 50');
process.exitCode = 1;
NODE
