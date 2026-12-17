/**
 * The layers of `src/`: a module imports only from its own layer and the ones before it, types included (a type from a
 * later layer still couples the contract) — core ← git ← flow ← scenario ← config ← provider ← runtime ← status ←
 * engine ← cli. The imports are read twice over: Bun's scanner for values and `import(…)`, and a scan of the text for
 * the type-only declarations it drops (`import type`, `export type … from`, `{ type X }`, `import("…").T`). What breaks
 * the order today is listed in `PENDING` (to fix: an entry gone stale fails too, so the list only shrinks); `ALLOWED`
 * is what stays.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { expect, test } from 'bun:test';

const SRC = join(import.meta.dir, '..', 'src');

/** Each layer by where its modules are: a folder (`x/`) or a file. */
const LAYERS: readonly (readonly [string, readonly string[]])[] = [
  ['core', ['core/']],
  ['git', ['git/']],
  ['flow', ['flow/']],
  ['scenario', ['scenario/']],
  ['config', ['config/']],
  ['provider', ['provider/']],
  ['runtime', ['runtime/']],
  ['status', ['status/']],
  ['engine', ['engine/']],
  ['cli', ['cli/']],
];

const ALLOWED = new Set<string>([]);

const PENDING = new Set<string>([]);

function layer(file: string): number {
  return LAYERS.findIndex(([, places]) =>
    places.some((place) => (place.endsWith('/') ? file.startsWith(place) : file === place)),
  );
}

/** `from -> to` for every import, types included, from a later layer, paths under `src/`. */
function upward(): string[] {
  const loaders = { ts: new Bun.Transpiler({ loader: 'ts' }), tsx: new Bun.Transpiler({ loader: 'tsx' }) };
  const declarations = /(?:^|\n)[ \t]*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/g; // [^;]: braces over lines
  const loads = /import\s*\(\s*["']([^"']+)["']\s*\)/g;
  const files = (readdirSync(SRC, { recursive: true }) as string[]).filter(
    (f) => /\.tsx?$/.test(f) && !f.includes('codex_protocol'),
  ); // generated: types only
  const found: string[] = [];
  for (const file of files.sort()) {
    const text = readFileSync(join(SRC, file), 'utf8');
    const scanner = file.endsWith('.tsx') ? loaders.tsx : loaders.ts;
    const paths = new Set([
      ...scanner.scanImports(text).map(({ path }) => path),
      ...[...text.matchAll(declarations), ...text.matchAll(loads)].map(([, path]) => path ?? ''),
    ]);
    for (const path of paths) {
      if (!path.startsWith('.')) continue;
      const to = relative(SRC, resolve(dirname(join(SRC, file)), path));
      if (to.includes('codex_protocol') || !/\.tsx?$/.test(to)) continue; // data (package.json) is no layer's
      const [from, into] = [layer(file), layer(to)];
      if (from < 0 || into < 0) found.push(`${file} -> ${to}: not in a layer`);
      else if (into > from) found.push(`${file} -> ${to}`);
    }
  }
  return found;
}

test('imports, types included, go from later layers to earlier ones only', () => {
  const found = upward();
  expect(found.filter((entry) => !ALLOWED.has(entry) && !PENDING.has(entry))).toEqual([]);
  expect([...PENDING, ...ALLOWED].filter((entry) => !found.includes(entry))).toEqual([]); // fixed: off the list
});
