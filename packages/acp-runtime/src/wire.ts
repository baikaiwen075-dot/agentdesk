import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';

export type Fields = Record<string, unknown>;

export function fields(value: unknown): Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Fields : {};
}

export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function readLines(stream: Readable, onLine: (line: string) => void): void {
  // The stream decoder keeps split UTF-8 code points intact across pipe reads.
  const lines = createInterface({ input: stream.setEncoding('utf8'), crlfDelay: Infinity });
  lines.on('line', (line: string) => {
    if (line.trim()) onLine(line);
  });
  lines.on('error', (error) => onLine(error.message));
}
