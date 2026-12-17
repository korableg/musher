/** Regenerate or compare the checked-in app-server types with the Codex CLI used in the agent image. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CODEX_PROTOCOL_VERSION } from '../src/provider/openai/protocol_version.ts';

function files(directory: string): Map<string, string> {
  const sources = new Map<string, string>();
  if (existsSync(directory)) {
    for (const path of readdirSync(directory, { recursive: true, encoding: 'utf8' }).sort((a, b) =>
      a.localeCompare(b),
    )) {
      if (path.endsWith('.ts')) sources.set(path, readFileSync(join(directory, path), 'utf8'));
    }
  }
  return sources;
}

function generate(binary: string): Map<string, string> {
  const run = (...args: string[]) => {
    const result = Bun.spawnSync([binary, ...args]);
    if (!result.success) throw new Error(`${binary} ${args.join(' ')} failed: ${result.stderr.toString().trim()}`);
    return result.stdout.toString().trim();
  };
  const version = run('--version');
  if (version !== `codex-cli ${CODEX_PROTOCOL_VERSION}`) {
    throw new Error(`Expected codex-cli ${CODEX_PROTOCOL_VERSION}, got ${version}. Set CODEX_BIN to the matching CLI.`);
  }

  const temporary = mkdtempSync(join(tmpdir(), 'musher-codex-'));
  try {
    run('app-server', 'generate-ts', '--out', temporary);
    const generated = files(temporary);
    if (!generated.has('index.ts') || !generated.has('v2/index.ts')) throw new Error('Empty or incomplete protocol');
    // Bun imports local sources by filename. Preserve all other generator output byte for byte.
    const relative = /^(?:import|export) .*? from ["'](\.{1,2}\/[^"']+)(?=["'])/gm;
    for (const [file, text] of generated) {
      generated.set(
        file,
        text.replace(relative, (line, path: string) => {
          const target = join(dirname(file), path);
          if (path.endsWith('.ts') && generated.has(target)) return line;
          if (generated.has(`${target}.ts`)) return `${line}.ts`;
          if (generated.has(join(target, 'index.ts'))) return `${line}/index.ts`;
          throw new Error(`Unresolved Codex protocol import in ${file}: ${path}`);
        }),
      );
    }
    return generated;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export function codexProtocol(target: string, binary: string, check: boolean): void {
  const generated = generate(binary);
  const existing = files(target);
  const paths = new Set([...existing.keys(), ...generated.keys()]);
  const changed = [...paths].filter((path) => existing.get(path) !== generated.get(path));
  if (check) {
    if (changed.length) throw new Error(`Codex protocol differs. Run bun run codex:gen.\n${changed.join('\n')}`);
    return;
  }
  for (const path of changed) {
    const old = existing.get(path);
    if (old !== undefined && !old.startsWith('// GENERATED CODE! DO NOT MODIFY BY HAND!'))
      throw new Error(`Not a generated file: ${path}`);
  }
  for (const path of changed) {
    const output = join(target, path);
    const content = generated.get(path);
    if (content === undefined) rmSync(output);
    else {
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, content);
    }
  }
}

if (import.meta.main) {
  const target = join(import.meta.dirname, '../src/provider/openai/codex_protocol');
  codexProtocol(target, process.env.CODEX_BIN || 'codex', process.argv.includes('--check'));
}
