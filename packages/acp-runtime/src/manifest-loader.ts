import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ProviderManifestSchema, type ProviderManifest } from '@agentdesk/shared';
import { parse } from 'yaml';

export async function loadProviderManifests(providersDir: string): Promise<ProviderManifest[]> {
  const files = (await readdir(providersDir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && /\.ya?ml$/i.test(entry.name))
    .map((entry) => entry.name).sort();
  const providers = new Map<string, ProviderManifest>();
  for (const file of files) {
    const path = join(providersDir, file);
    let manifest: ProviderManifest;
    try {
      manifest = ProviderManifestSchema.parse(parse(await readFile(path, 'utf8')));
    } catch (cause) {
      throw new Error('Invalid provider manifest: ' + path, { cause });
    }
    if (providers.has(manifest.id)) throw new Error('Duplicate provider id: ' + manifest.id);
    providers.set(manifest.id, manifest);
  }
  return [...providers.values()];
}
