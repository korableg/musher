import { describe, expect, test } from 'bun:test';
import { AgentText, AgentToolCall, NodeStarted, Waiting } from '../src/core/events.ts';
import { MASK, Redactor } from '../src/engine/redact.ts';
import { request } from '../src/flow/form.ts';
import { choice, form, text } from './forms.ts';

const SECRET = 'Zx81secretValue42';

describe('the redactor', () => {
  const redactor = new Redactor([SECRET, 'short']);

  test('a known value anywhere; the shapes of passwords and tokens', () => {
    expect(redactor.text(`IP=10.0.0.1; P=${SECRET}; mysql -h $IP -u migration -p$P db`)).toBe(
      `IP=10.0.0.1; P=${MASK}; mysql -h $IP -u migration -p$P db`,
    );
    expect(redactor.text("mysql -h h -u u -p'Other1' db")).toBe(`mysql -h h -u u -p${MASK} db`);
    expect(redactor.text('mysql -pOther1 db')).toBe(`mysql -p${MASK} db`);
    expect(redactor.text('clickhouse client --password dummy')).toBe(`clickhouse client --password ${MASK}`);
    expect(redactor.text('MYSQL_PWD=abc mysql db')).toBe(`MYSQL_PWD=${MASK} mysql db`);
    expect(redactor.text('curl -H "X-Vault-Token: dummy" https://vault')).toBe(
      `curl -H "X-Vault-Token: ${MASK}" https://vault`,
    );
    expect(redactor.text("curl -H 'Authorization: Bearer eyJabc' x")).toBe(`curl -H 'Authorization: Bearer ${MASK}' x`);
  });

  test('a text cut short in the middle of a secret: its head masked', () => {
    expect(redactor.text(`P=${SECRET.slice(0, 10)}`)).toBe(`P=${MASK}`);
    expect(redactor.text(`see ${SECRET.slice(0, 4)}`)).toBe(`see ${SECRET.slice(0, 4)}`); // too short to tell
  });

  test("a form's blocks: nested text cleaned too", () => {
    const f = request(
      'plan',
      form({ title: 'План', blocks: [text(`mysql -u m -p'${SECRET}' db`)], choices: [choice('ok')] }),
    );
    const clean = redactor.event(new Waiting('r1', 'plan', f));
    expect(clean).toBeInstanceOf(Waiting);
    expect(JSON.stringify(clean)).not.toContain(SECRET);
    expect(clean.form.blocks[0]).toMatchObject({ text: `mysql -u m -p${MASK} db` });
  });

  test('ports and short values stay', () => {
    expect(redactor.text('redis-cli -h 10.0.0.1 -p 6382 KEYS x')).toBe('redis-cli -h 10.0.0.1 -p 6382 KEYS x');
    expect(redactor.text('docker run -p8080:80 img')).toBe('docker run -p8080:80 img');
    expect(redactor.text('a short word')).toBe('a short word');
  });

  test('an event: a copy of the same class with the text cleaned; a clean one is the same object', () => {
    const call = new AgentToolCall('checker', 'Bash', `P=${SECRET}; mysql -p$P`);
    const clean = redactor.event(call);
    expect(clean).toBeInstanceOf(AgentToolCall);
    expect(clean).toEqual(new AgentToolCall('checker', 'Bash', `P=${MASK}; mysql -p$P`));
    expect(call.detail).toContain(SECRET); // the original untouched
    const text = new AgentText('checker', 'nothing here');
    expect(redactor.event(text)).toBe(text);
    const node = new NodeStarted('code');
    expect(redactor.event(node)).toBe(node);
  });
});

test('transient secrets are registered after construction, including short values', () => {
  const redactor = new Redactor();
  redactor.add(['ephemeral-private-token', 'q7']);
  expect(redactor.text('ephemeral-private-token q7')).toBe(`${MASK} ${MASK}`);
});

test('a token streamed in small chunks cannot be reconstructed from text events', () => {
  const secret = 'Zx81secretValue42';
  const redactor = new Redactor();
  redactor.add([secret]);
  const chunks = ['value: Z', 'x8', '1se', 'cret', 'Value', '42 end'];
  const output = chunks.map((chunk) => redactor.event(new AgentText('writer', chunk)).text).join('');
  expect(output).toBe(`value: ${MASK} end`);
  expect(redactor.event(new AgentText('other', 'safe output')).text).toBe('safe output');
});

test('replay checks decoded values and dynamic keys, including opaque and escaped JSON checkpoint payloads', () => {
  const redactor = new Redactor();
  redactor.add(['a"secret', 'q7', '0']);
  for (const value of [
    { field: 'a"secret' },
    { q7: 'field' },
    Buffer.from('opaque:q7'),
    Buffer.from('{"x":"a\\"secret"}'),
  ])
    expect(() => redactor.assertSafe(value)).toThrow('registered credential');
  expect(() => redactor.assertSafe({ attempt: 0, ok: true })).not.toThrow();
  expect(() => redactor.assertSafe(Buffer.from('{"attempt":0,"ok":true}'))).not.toThrow();
});
