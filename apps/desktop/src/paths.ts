import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export function resolvePaths(isPackaged: boolean, resourcesPath: string, env = process.env) {
  const dataDir = resolve(env.AGENTDESK_DATA_DIR || join(homedir(), '.agentdesk'));
  const repo = resolve(import.meta.dirname, '../../..');
  return {
    dataDir,
    relayEnvPath: join(dataDir, 'relay.env'),
    statePath: join(dataDir, 'desktop-state.json'),
    logPath: join(dataDir, 'desktop.log'),
    providersDir: join(isPackaged ? resourcesPath : repo, 'providers'),
    webDistDir: isPackaged ? join(resourcesPath, 'web-dist') : join(repo, 'apps/web/dist'),
  };
}
export type DesktopPaths = ReturnType<typeof resolvePaths>;

export interface Bounds { width: number; height: number; x: number; y: number }

function clamp(value: number | undefined, fallback: number, min: number, max: number) {
  return Math.min(max, Math.max(min, Number.isFinite(value) ? Math.round(value!) : fallback));
}

/** Work areas are in Electron DIPs, primary display first. Preserve negative multi-monitor coordinates. */
export function loadBounds(path: string, areas: readonly Bounds[]): Bounds {
  let saved: Partial<Bounds> = {};
  try { saved = JSON.parse(readFileSync(path, 'utf8')) ?? {}; }
  catch { /* First launch or interrupted write. */ }
  const area = areas.find(a => saved.x !== undefined && saved.y !== undefined
    && saved.x >= a.x && saved.x < a.x + a.width && saved.y >= a.y && saved.y < a.y + a.height)
    ?? areas[0] ?? { x: 0, y: 0, width: 1440, height: 900 };
  const width = clamp(saved.width, 1360, 800, area.width);
  const height = clamp(saved.height, 860, 540, area.height);
  return {
    width, height,
    x: clamp(saved.x, area.x + Math.floor((area.width - width) / 2), area.x, area.x + area.width - width),
    y: clamp(saved.y, area.y + Math.floor((area.height - height) / 2), area.y, area.y + area.height - height),
  };
}

export function saveBounds(path: string, { width, height, x, y }: Bounds) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path + '.tmp', JSON.stringify({ width, height, x, y }), 'utf8');
  renameSync(path + '.tmp', path);
}

export function logDesktop(path: string, message: string) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const line = new Date().toISOString() + ' ' + message.slice(0, 512).replace(/[\r\n]/g, ' ') + '\n';
    const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
    if (size + Buffer.byteLength(line) > 1024 * 1024) renameSync(path, path + '.1');
    appendFileSync(path, line, 'utf8');
  } catch { /* An unavailable log must not block shutdown. */ }
}
