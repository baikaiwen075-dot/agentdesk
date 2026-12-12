import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

// electron-builder's beforeBuild contract: all dependencies are already bundled.
// Skip both native rebuilds and a second copy of the workspace dependency tree.
export function beforeBuild() { return false; }

const root = resolve(import.meta.dirname, '..');
if (import.meta.main) await bundle();

async function bundle() {
  if (['icon.png', 'icon.ico', 'tray.png', 'tray-alert.png'].some(name => !existsSync(join(root, 'assets', name)))) {
    execFileSync(process.execPath, [join(import.meta.dirname, 'generate-icons.mjs')], {
      shell: false, windowsHide: true, stdio: 'inherit',
      env: { ...process.env, PYTHONUTF8: '1', FORCE_COLOR: '0', NO_COLOR: '1', LANG: 'en_US.UTF-8', LC_ALL: 'C.UTF-8' },
    });
  }

  // Bundle workspace sources even on a clean checkout without prebuilt package dist directories.
  const alias = { '@agentdesk/daemon': resolve(root, '../daemon/src/index.ts') };
  for (const name of ['shared', 'acp-runtime', 'git-worktree', 'config-compiler', 'relay-protocol', 'core']) {
    alias['@agentdesk/' + name] = resolve(root, '../../packages', name, 'src/index.ts');
  }
  await build({
    absWorkingDir: root, entryPoints: ['src/main.ts'], outfile: 'dist/main.js', alias,
    bundle: true, platform: 'node', format: 'esm', target: 'node24', external: ['electron'],
    banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
    logLevel: 'info',
  });
}
