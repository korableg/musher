/** The `musher` process: `bun src/cli/app.ts …` (bin/musher), or the compiled `dist/musher`. */

import { main } from './main.ts';

// `musher status | head -1`: the reader gone is no error of ours (a run's view stops the run on it, see plain.ts)
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') throw error;
});

process.exitCode = await main(process.argv.slice(2));
