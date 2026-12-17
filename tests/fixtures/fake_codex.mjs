// A real process standing in for `sbx exec -i … codex app-server`: answers the handshake, a thread and one turn
// whose final answer is its own argv and FAKE_SECRET (so a test sees what reached the process). FAKE_CODEX=die: it
// complains on stderr and exits 1 after `initialize`, as a runtime without a login does.
import { createInterface } from 'node:readline';
import { CODEX_PROTOCOL_VERSION } from '../../src/provider/openai/protocol_version.ts';
import { message, turn } from '../codex_fake.ts';

const send = (reply) => process.stdout.write(`${JSON.stringify(reply)}\n`);
const ids = { threadId: 'th-real', turnId: 'u1' };

createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === 'initialize') {
    if (process.env.FAKE_CODEX === 'die') {
      process.stderr.write('Error: not logged in\n');
      process.exit(1);
    }
    send({
      id: m.id,
      result: {
        userAgent: `codex/${CODEX_PROTOCOL_VERSION}`,
        codexHome: '/h',
        platformFamily: 'unix',
        platformOs: 'linux',
      },
    });
  } else if (m.method === 'thread/start') {
    send({ id: m.id, result: { thread: { id: 'th-real' }, model: 'gpt-real', reasoningEffort: 'low' } });
  } else if (m.method === 'turn/start') {
    send({ id: m.id, result: { turn: turn('inProgress') } });
    const text = JSON.stringify({ argv: process.argv.slice(2), secret: process.env.FAKE_SECRET ?? null });
    const item = message(text);
    send({ method: 'item/completed', params: { ...ids, completedAtMs: 0, item } });
    send({
      method: 'turn/completed',
      params: { threadId: 'th-real', turn: turn('completed') },
    });
  }
});
