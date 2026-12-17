export interface RuntimeEnvironment {
  readonly env: Readonly<Record<string, string>>;
  readonly secret: Readonly<Record<string, string>>;
}

export function runtimeEnvironment(
  env: Readonly<Record<string, string>>,
  secret: Readonly<Record<string, string>>,
): RuntimeEnvironment {
  const invalid = [...Object.entries(env), ...Object.entries(secret)].some(
    ([name, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== 'string' || value.includes('\0'),
  );
  if (invalid || Object.keys(env).some((name) => Object.hasOwn(secret, name)))
    throw new Error('invalid scenario runtime environment');
  return Object.freeze({ env: Object.freeze({ ...env }), secret: Object.freeze({ ...secret }) });
}
