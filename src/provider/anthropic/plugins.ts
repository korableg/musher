/**
 * The Claude plugins of musher.yaml: `name@marketplace` → the dir Claude Code installed it to. The provider loads
 * them, the runtime mounts their dirs, `doctor` checks them.
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ConfigError, expand } from '../../config/model.ts';
import { errorMessage } from '../../core/errors.ts';

/** Where Claude Code records its installed plugins. */
function installedPluginsPath(): string {
  return join(homedir(), '.claude', 'plugins', 'installed_plugins.json');
}

const Installed = z.object({
  plugins: z.record(z.string(), z.array(z.object({ installPath: z.string() }))).default({}),
});

/** `name@marketplace` → the dir Claude Code installed it to; a path (with `/`) is a plugin dir already. */
export function resolvePlugins(plugins: readonly string[], registry = installedPluginsPath()): string[] {
  let installed: Record<string, { installPath: string }[]> | null = null;
  const paths: string[] = [];
  for (const plugin of plugins) {
    if (plugin.includes('/')) {
      paths.push(expand(plugin));
      continue;
    }
    if (installed === null) {
      try {
        installed = Installed.parse(JSON.parse(readFileSync(registry, 'utf8'))).plugins;
      } catch (error) {
        throw new ConfigError(`plugin ${JSON.stringify(plugin)}: can't read ${registry}: ${errorMessage(error)}`);
      }
    }
    const last = installed[plugin]?.at(-1);
    if (last === undefined)
      throw new ConfigError(`plugin ${JSON.stringify(plugin)} is not installed (see ${registry})`);
    paths.push(last.installPath);
  }
  return paths;
}
