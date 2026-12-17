/**
 * `bun run build`: musher as one executable, `dist/musher`. Ink's devtools (`react-devtools-core`, only with
 * DEV=true and the package installed) is a stub here: the bundler would hoist its import and fail at start.
 */

import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { MIGRATIONS } from '../src/engine/migrations/index.ts';

const root = join(import.meta.dirname, '..');

function versionOf(): string {
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
  try {
    const git = (...args: string[]) => Bun.spawnSync(['git', ...args], { cwd: root });
    const sha = git('rev-parse', 'HEAD');
    const status = git('status', '--porcelain');
    if (!sha.success || !status.success) return version;
    const dirty = status.stdout.toString().trim() !== '';
    return `${version}+${sha.stdout.toString().trim().slice(0, 7)}${dirty ? '.dirty' : ''}`;
  } catch {
    return version;
  }
}

const built = await Bun.build({
  entrypoints: [join(root, 'src', 'cli', 'app.ts')],
  compile: { outfile: join(root, 'dist', 'musher') },
  define: {
    MUSHER_VERSION: JSON.stringify(versionOf()),
    MUSHER_MIGRATIONS: JSON.stringify(JSON.stringify(MIGRATIONS)),
  },
  plugins: [
    {
      name: 'no-devtools',
      setup(build) {
        build.onResolve({ filter: /^react-devtools-core$/ }, () => ({
          path: 'react-devtools-core',
          namespace: 'stub',
        }));
        build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export default { connectToDevTools() {} };',
          loader: 'js',
        }));
      },
    },
  ],
  throw: false,
});
// `--compile` writes the executable to a `.<hash>-00000000.bun-build` next to it first and doesn't always remove it
for (const dir of new Set([root, process.cwd()])) {
  for (const name of readdirSync(dir)) if (name.endsWith('.bun-build')) rmSync(join(dir, name), { force: true });
}
for (const log of built.logs) console.error(log);
if (!built.success) process.exit(1);
console.log(built.outputs.map((o) => o.path).join('\n'));
