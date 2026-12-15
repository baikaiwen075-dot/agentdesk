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
pnpm --version || fail 'Install the pinned pnpm version.'
umask 022
[[ -f node_modules/typescript/bin/tsc ]] || pnpm install --frozen-lockfile
pnpm run build
[[ -s apps/daemon/dist/worker-cli.js && -s apps/relay/dist/cli.js ]] || fail 'Build output incomplete.'

sudo true
if ! sudo test -f /etc/agentdesk/relay.env; then
  fail 'Run install-relay.sh first to provision the local relay and its client credentials.'
fi
# PID 1 reads both root-only files. No plaintext token in argv, shell variables or logs.
sudo /usr/bin/python3 -I - <<'PY'
import fcntl, hashlib, os, re, secrets, stat, tempfile
from pathlib import Path

base = Path('/etc/agentdesk')
relay = base / 'relay.env'
worker = base / 'worker.env'
directory = os.open(base, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
fcntl.flock(directory, fcntl.LOCK_EX)
metadata = os.fstat(directory)
if metadata.st_uid != 0 or metadata.st_mode & 0o022:
    raise SystemExit('Unsafe /etc/agentdesk ownership or permissions')

def read(path):
    info = path.lstat()
    if info.st_uid != 0 or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise SystemExit('Unsafe environment file')
    return path.read_bytes()

def setting(data, key):
    matches = re.findall(rb'(?m)^[ \t]*' + key + rb'[ \t]*=([^\n]*)', data)
    if not matches:
        return None
    if len(matches) != 1:
        raise SystemExit('Duplicate credential setting')
    value = matches[0].strip()
    if value.startswith((b'"', b"'")) and value.endswith(value[:1]):
        value = value[1:-1]
    if not value or re.search(rb'\s', value):
        raise SystemExit('Invalid worker credential')
    return value

def save(path, data):
    with tempfile.NamedTemporaryFile(dir=base, delete=False) as output:
        os.fchmod(output.fileno(), 0o600)
        output.write(data)
        output.flush()
        os.fsync(output.fileno())
    os.replace(output.name, path)

data = read(relay)
digest = setting(data, b'RELAY_WORKER_TOKEN_HASH')
plain = setting(data, b'RELAY_WORKER_TOKEN')
if worker.exists() or worker.is_symlink():
    token = setting(read(worker), b'AGENTDESK_WORKER_TOKEN')
    if not token:
        raise SystemExit('Existing worker.env has no token. Check it before retrying.')
elif digest is not None and plain is None:
    raise SystemExit('Worker digest exists. Restore the matching worker.env before retrying.')
else:
    token = plain or secrets.token_urlsafe(32).encode()
expected = hashlib.sha256(token).hexdigest().encode()
if (digest is not None and digest.lower() != expected) or (plain is not None and plain != token):
    raise SystemExit('Worker credentials do not match. Existing files unchanged.')
if not worker.exists():
    save(worker, b'AGENTDESK_NODE_ID=oci-phoenix\nAGENTDESK_RELAY_URL=ws://127.0.0.1:4790\nAGENTDESK_WORKER_TOKEN=' + token + b'\n')
if digest is None:
    save(relay, data + (b'' if data.endswith(b'\n') else b'\n') + b'RELAY_WORKER_TOKEN_HASH=' + expected + b'\n')
for path in (relay, worker):
    os.chown(path, 0, 0)
    os.chmod(path, 0o600)
PY
unit=agentdesk-worker.service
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
    if (response.ok && health.workerConnected && health.nodes.some(n => n.id === 'oci-phoenix' && n.status === 'online')) {
      console.log('oci-phoenix online');
      process.exit(0);
    }
  } catch { /* services starting */ }
  await sleep(1000);
}
console.error('Worker offline. Inspect sudo journalctl -u agentdesk-relay -u agentdesk-worker -n 50');
process.exitCode = 1;
NODE
