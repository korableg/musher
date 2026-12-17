import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { codexProtocol } from '../scripts/codex_protocol.ts';
import { CODEX_PROTOCOL_VERSION } from '../src/provider/openai/protocol_version.ts';
import { tempDir } from './toy.ts';

const header = '// GENERATED CODE! DO NOT MODIFY BY HAND!';

function cli(version: string): string {
  const script = join(tempDir(), 'codex');
  writeFileSync(
    script,
    `#!/bin/sh
set -eu
if [ "$1" = "--version" ]; then
  echo "codex-cli ${version}"
  exit 0
fi
[ "$#" -eq 4 ] && [ "$1 $2 $3" = "app-server generate-ts --out" ] || exit 1
mkdir -p "$4/v2"
echo '${header}' > "$4/Foo.ts"
echo '${header}' > "$4/v2/Bar.ts"
cat > "$4/index.ts" <<'END'
${header}
export * as v2 from "./v2";
END
cat > "$4/v2/index.ts" <<'END'
${header}
import type { Foo } from "../Foo";
export type { Bar } from "./Bar.ts";
END
`,
    { mode: 0o755 },
  );
  return script;
}

test('Codex generation normalizes imports and check reports stale, changed and missing files without writing', () => {
  const target = tempDir();
  const binary = cli(CODEX_PROTOCOL_VERSION);
  const old = join(target, 'stale.ts');
  const index = join(target, 'index.ts');
  const nested = join(target, 'v2/index.ts');
  writeFileSync(old, `${header}\n// obsolete`);
  writeFileSync(index, `${header}\n// outdated`);
  expect(() => codexProtocol(target, binary, true)).toThrow('v2/index.ts');
  expect(readFileSync(old, 'utf8')).toBe(`${header}\n// obsolete`);
  expect(readFileSync(index, 'utf8')).toBe(`${header}\n// outdated`);
  expect(existsSync(nested)).toBe(false);

  codexProtocol(target, binary, false);
  expect(existsSync(old)).toBe(false);
  expect(readFileSync(index, 'utf8')).toContain('export * as v2 from "./v2/index.ts";');
  expect(readFileSync(nested, 'utf8')).toContain('import type { Foo } from "../Foo.ts";');
  expect(readFileSync(nested, 'utf8')).toContain('export type { Bar } from "./Bar.ts";');
  codexProtocol(target, binary, false);
  codexProtocol(target, binary, true);
});

test('generation leaves all files untouched if an obsolete source is not owned by the generator', () => {
  const target = tempDir();
  const binary = cli(CODEX_PROTOCOL_VERSION);
  const local = join(target, 'local.ts');
  writeFileSync(local, '// handwritten');
  expect(() => codexProtocol(target, binary, false)).toThrow('Not a generated file: local.ts');
  expect(readFileSync(local, 'utf8')).toBe('// handwritten');
  expect(existsSync(join(target, 'index.ts'))).toBe(false);
});

test('both commands refuse an unexpected CLI version before generation', () => {
  const target = tempDir();
  const binary = cli('9.8.7');
  for (const check of [true, false]) {
    expect(() => codexProtocol(target, binary, check)).toThrow(`Expected codex-cli ${CODEX_PROTOCOL_VERSION}`);
    expect(existsSync(join(target, 'index.ts'))).toBe(false);
  }
});
