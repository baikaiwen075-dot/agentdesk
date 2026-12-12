import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function loadIcons(dir = join(import.meta.dirname, '../assets')) {
  return {
    window: readFileSync(join(dir, 'icon.png')),
    tray: readFileSync(join(dir, 'tray.png')),
    alert: readFileSync(join(dir, 'tray-alert.png')),
  };
}
