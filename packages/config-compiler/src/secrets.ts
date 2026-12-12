import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AgentDeskError } from '@agentdesk/shared';
import { writePrivateFile } from './files.js';

export function resolveSecretTemplates(value: string, resolver: (name: string) => string | undefined): string {
  return value.replace(/\$\{secret:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    const secret = resolver(name);
    if (secret === undefined) throw new AgentDeskError('SECRET_NOT_FOUND', 'Missing secret: ' + name);
    return secret;
  });
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export class SecretStore {
  readonly #values = new Map<string, string>();

  readonly get = (name: string): string | undefined => this.#values.get(name);
  set(name: string, value: string): void { this.#values.set(name, value); }

  save(path: string, passphrase: string): void {
    if (!passphrase) throw new Error('A secret store passphrase is required');
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = scryptSync(passphrase, salt, 32);
    try {
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(JSON.stringify(Object.fromEntries(this.#values)), 'utf8'), cipher.final()]);
      writePrivateFile(path, JSON.stringify({
        version: 1, salt: salt.toString('base64'), iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64'),
      }) + '\n');
    } finally {
      key.fill(0);
    }
  }

  static load(path: string, passphrase: string): SecretStore {
    const raw = readFileSync(path, 'utf8');
    let key: Buffer | undefined;
    try {
      const envelope: unknown = JSON.parse(raw);
      if (!record(envelope) || envelope.version !== 1 || !passphrase) throw new Error();
      const bytes = (name: string, length?: number) => {
        const value = envelope[name];
        if (typeof value !== 'string') throw new Error();
        const result = Buffer.from(value, 'base64');
        if (result.toString('base64') !== value || (length !== undefined && result.length !== length)) throw new Error();
        return result;
      };
      key = scryptSync(passphrase, bytes('salt', 16), 32);
      const decipher = createDecipheriv('aes-256-gcm', key, bytes('iv', 12));
      decipher.setAuthTag(bytes('tag', 16));
      const data = Buffer.concat([decipher.update(bytes('data')), decipher.final()]);
      const values: unknown = JSON.parse(data.toString('utf8'));
      if (!record(values)) throw new Error();
      const store = new SecretStore();
      for (const [name, value] of Object.entries(values)) {
        if (typeof value !== 'string') throw new Error();
        store.set(name, value);
      }
      return store;
    } catch {
      throw new Error('Could not authenticate or decrypt the secret store');
    } finally {
      key?.fill(0);
    }
  }
}
