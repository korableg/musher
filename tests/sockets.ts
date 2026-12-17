/**
 * Whether a process may listen on a unix socket here. A scenario serves on one, so every test that starts a real
 * scenario process needs it; a sandbox may forbid it (EPERM): those tests
 * are skipped then, with a warning — they run where sockets are allowed.
 */

import { rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function probe(): Promise<boolean> {
  const path = join(tmpdir(), `musher-probe-${process.pid}.sock`);
  rmSync(path, { force: true });
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, resolve);
    });
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES') return false;
    throw error;
  } finally {
    server.close();
    rmSync(path, { force: true });
  }
}

export const canListen = await probe();

/** Says once, for a test file, that its socket tests don't run here. */
export function warnIfNoSockets(what: string): void {
  if (!canListen) console.warn(`${what}: not checked, listening on a unix socket is not allowed here (EPERM)`);
}
