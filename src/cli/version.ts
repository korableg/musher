import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pkg from '../../package.json' with { type: 'json' };

declare const MUSHER_VERSION: string | undefined;

export function sourceVersion(packageRoot: string): string {
  try {
    const commit = readFileSync(join(packageRoot, '.bun-tag'), 'utf8').trim();
    if (/^[a-f0-9]{40}$/.test(commit)) return `${pkg.version}+${commit.slice(0, 7)}`;
  } catch {
    // An unpacked source tree has no Bun Git marker.
  }
  return pkg.version;
}

export const VERSION =
  typeof MUSHER_VERSION === 'string' ? MUSHER_VERSION : sourceVersion(resolve(import.meta.dirname, '../..'));
