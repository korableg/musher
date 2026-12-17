const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([a-z0-9-]+(?:\.[a-z0-9-]+)*))?(?:\+[a-z0-9-]+(?:\.[a-z0-9-]+)*)?$/i;

function isVersion(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = SEMVER.exec(value);
  return match !== null && !match[4]?.split('.').some((id) => /^0\d+$/.test(id));
}

export function checkVersion(base: unknown, head: unknown): void {
  const versions = `package.json versions (base ${JSON.stringify(base)}, head ${JSON.stringify(head)})`;
  if (!isVersion(base) || !isVersion(head)) throw new Error(`${versions} must both be valid SemVer strings.`);
  if (Bun.semver.order(head, base) <= 0) throw new Error(`${versions} must increase from base to head.`);
}

function versionAt(ref: string): unknown {
  const result = Bun.spawnSync(['git', 'show', '--end-of-options', `${ref}:package.json`]);
  if (!result.success) throw new Error(`Cannot read package.json at ${ref}. ${result.stderr.toString().trim()}`);
  const manifest = JSON.parse(result.stdout.toString()) as { version?: unknown } | null;
  return manifest?.version;
}

if (import.meta.main) {
  const [base, head] = Bun.argv.slice(2);
  if (!base || !head) {
    console.error('Usage: bun run version:check <base-ref> <head-ref>');
    process.exit(1);
  }
  try {
    checkVersion(versionAt(base), versionAt(head));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error('For a patch release, run bun pm version patch --no-git-tag-version and commit package.json.');
    process.exitCode = 1;
  }
}
