/**
 * The developer's attachments: tokens and masks, the engine's shelf on both stores, the prompt's tokens resolved on the
 * way into a provider (missing, another run's, a path an agent wrote), the engine's API — attach, a run's agents
 * getting them, a resume keeping them, discard — and the developer's own paths kept out of everything the run keeps
 * and shows.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { masked, masks, parts, tokenIds, tokenOf, type Attachment } from '../src/core/attachments.ts';
import { type FlowEvent } from '../src/core/events.ts';
import { Engine } from '../src/engine/api.ts';
import { Attachments, PENDING, resolve, withAttachments } from '../src/engine/attachments.ts';
import { FlowError } from '../src/engine/errors.ts';
import type { RunRecord, Store } from '../src/engine/store.ts';
import { FormError } from '../src/flow/form.ts';
import type { AgentProvider, AgentRun } from '../src/provider/base.ts';
import { DryRunProvider } from '../src/provider/dry_run.ts';
import { agentCall, fakeFlow, FakeScenario, stateOf, type Step, type Work } from './fake_scenario.ts';
import { png, STORES, toy, type StoreKind } from './toy.ts';

/** A JPEG's first bytes: SOI, an APP0, a baseline frame of `width`×`height`. */
function jpeg(width: number, height: number): Buffer {
  const app0 = [0xff, 0xe0, 0x00, 0x10, ...Buffer.from('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0];
  const sof = [
    0xff,
    0xc0,
    0x00,
    0x11,
    8,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    3,
    1,
    0x22,
    0,
    2,
    0x11,
    1,
    3,
    0x11,
    1,
  ];
  return Buffer.from([0xff, 0xd8, ...app0, ...sof, 0xff, 0xd9]);
}

const found =
  (...all: Attachment[]) =>
  (id: string) =>
    all.find((a) => a.id === id);

function attachment(id: string, kind: 'image' | 'file', name: string): Attachment {
  return {
    id,
    run: null,
    kind,
    name,
    mime: '',
    path: `/s/${id}-${name}`,
    size: 1,
    width: 652,
    height: 408,
    created: '',
  };
}

describe('tokens', () => {
  const shot = attachment('att-00000001', 'image', 'shot.png');
  const log = attachment('att-00000002', 'file', 'build.log');
  const other = attachment('att-00000003', 'image', 'two.png');

  test("the text's parts; ids each once, in their order", () => {
    const text = `see ${tokenOf(shot.id)} and ${tokenOf(log.id)}${tokenOf(shot.id)}`;
    expect(parts(text)).toEqual([
      { text: 'see ' },
      { id: shot.id, token: '[attachment:att-00000001]' },
      { text: ' and ' },
      { id: log.id, token: '[attachment:att-00000002]' },
      { id: shot.id, token: '[attachment:att-00000001]' },
    ]);
    expect(tokenIds(text)).toEqual([shot.id, log.id]);
    expect(tokenIds('[attachment:/abs/path] [attachment:att-xyz]')).toEqual([]); // only the id form is a token
  });

  test('masks: images numbered as they come, files by name; an unknown token stays as it is', () => {
    const text = `${tokenOf(log.id)} ${tokenOf(other.id)} ${tokenOf(shot.id)} ${tokenOf('att-0000000f')}`;
    expect([...masks(text, found(shot, log, other))]).toEqual([
      [log.id, '[file: build.log]'],
      [other.id, '[image #1]'],
      [shot.id, '[image #2]'],
    ]);
    expect(masked(text, found(shot, log, other))).toBe(
      '[file: build.log] [image #1] [image #2] [attachment:att-0000000f]',
    );
  });

  test('in a prompt: what the agent reads, the attachments in their order; one not found is missing', () => {
    const text = `look ${tokenOf(shot.id)}, ${tokenOf(log.id)}, ${tokenOf('att-0000000f')} and ${tokenOf(other.id)} ${tokenOf(shot.id)}`;
    const resolved = resolve(text, found(shot, log, other));
    expect(resolved.prompt).toBe(
      'look [image #1: shot.png, 652×408 → /s/att-00000001-shot.png], [file: build.log → /s/att-00000002-build.log], ' +
        '[attachment:att-0000000f (missing)] and [image #2: two.png, 652×408 → /s/att-00000003-two.png] [image #1: shot.png, 652×408 → /s/att-00000001-shot.png]',
    );
    expect(resolved.attachments.map((a) => a.id)).toEqual([shot.id, log.id, other.id]);
  });
});

function record(id: string): RunRecord {
  return {
    id,
    key: null,
    flow: 'f',
    scenario: null,
    status: 'running',
    ending: null,
    error: null,
    waiting: null,
    skip: [],
    routes: [],
    dry_run: null,
    request: '',
    repo: '',
    worktrees: [],
    remarks: [],
    created: '',
    updated: '',
  };
}

function shelfOn(kind: StoreKind): { shelf: Attachments; store: Store; dir: string } {
  const t = toy({ store: kind });
  const at = { flow: 'f', node: 'a', label: null, can_skip: false };
  const view = { stages: [], limits: [], summary: null, workspace: null };
  t.store.createRun(record('r1'), new Uint8Array(), at, view);
  t.store.createRun(record('r2'), new Uint8Array(), at, view);
  return { shelf: new Attachments(t.settings.stateDir, t.store), store: t.store, dir: t.dir };
}

describe.each(STORES)('the shelf (%s store)', (kind) => {
  test('a file copied in, a pending row; an image told by its bytes, its size read; bytes under a name', () => {
    const { shelf, store, dir } = shelfOn(kind);
    writeFileSync(join(dir, 'Screen shot.PNG'), png(652, 408));
    writeFileSync(join(dir, 'photo.txt'), jpeg(640, 480)); // a JPEG whatever its name
    writeFileSync(join(dir, 'report.pdf'), '%PDF-1.7');

    const shot = shelf.add({ path: join(dir, 'Screen shot.PNG') });
    const photo = shelf.add({ path: join(dir, 'photo.txt') });
    const report = shelf.add({ path: join(dir, 'report.pdf') });
    const pasted = shelf.add({ bytes: png(10, 20), name: 'clipboard.png' });

    expect(shot).toMatchObject({
      run: null,
      kind: 'image',
      name: 'Screen shot.PNG',
      mime: 'image/png',
      size: 33,
      width: 652,
      height: 408,
    });
    expect(shot.id).toMatch(/^att-[0-9a-f]{8}$/);
    expect(shot.path).toEndWith(join(PENDING, `${shot.id}-Screen_shot.PNG`));
    expect(readFileSync(shot.path).equals(png(652, 408))).toBe(true);
    expect(photo).toMatchObject({ kind: 'image', mime: 'image/jpeg', width: 640, height: 480 });
    expect(report).toMatchObject({ kind: 'file', mime: 'application/pdf', width: null, height: null });
    expect(pasted).toMatchObject({ kind: 'image', name: 'clipboard.png', width: 10, height: 20 });
    expect(store.listAttachments(null).map((a) => a.id)).toEqual([shot.id, photo.id, report.id, pasted.id]);
    expect(shelf.get(shot.id)).toEqual(shot);
  });

  test("a path that isn't a readable file is refused", () => {
    const { shelf, dir } = shelfOn(kind);
    expect(() => shelf.add({ path: join(dir, 'nope.png') })).toThrow(FlowError);
    expect(() => shelf.add({ path: dir })).toThrow(/не файл/);
  });

  test("a run takes a pending one (its file moves in); another run doesn't get it; forget drops only a pending one", () => {
    const { shelf, store, dir } = shelfOn(kind);
    writeFileSync(join(dir, 'a.png'), png(1, 1));
    const a = shelf.add({ path: join(dir, 'a.png') });
    const b = shelf.add({ bytes: png(1, 1), name: 'b.png' });

    const taken = shelf.take(a.id, 'r1');
    expect(taken).toMatchObject({ id: a.id, run: 'r1', path: join(shelf.dir('r1'), `${a.id}-a.png`) });
    expect([existsSync(a.path), existsSync(taken?.path ?? '')]).toEqual([false, true]);
    expect(shelf.take(a.id, 'r1')).toEqual(taken);
    expect(shelf.take(a.id, 'r2')).toBeUndefined(); // another run's
    expect(shelf.list('r1')).toEqual([taken as Attachment]);
    expect(shelf.forget(a.id)).toBe(false); // the run's stays
    expect(shelf.forget(b.id)).toBe(true);
    expect([existsSync(b.path), store.getAttachment(b.id)]).toEqual([false, undefined]);
    expect(shelf.take('att-0000000f', 'r1')).toBeUndefined();
    rmSync(taken?.path ?? '');
    expect(shelf.take(a.id, 'r1')).toBeUndefined(); // its file gone: missing
    writeFileSync(taken?.path ?? '', png(1, 1));

    store.deleteRun('r1');
    shelf.drop('r1');
    expect([store.getAttachment(a.id), existsSync(taken?.path ?? '')]).toEqual([undefined, false]);
  });

  test("the developer's path tokens attached and swapped for id tokens", () => {
    const { shelf, dir } = shelfOn(kind);
    writeFileSync(join(dir, 'x.log'), 'boom');
    const text = shelf.claim(`see [attachment:${join(dir, 'x.log')}] and [attachment:att-00000001]`);
    const [id] = tokenIds(text);
    expect(text).toBe(`see ${tokenOf(id ?? '')} and [attachment:att-00000001]`);
    expect(shelf.get(id ?? '')).toMatchObject({ name: 'x.log', kind: 'file', run: null });
    expect(() => shelf.claim('[attachment:/no/such/file.png]')).toThrow(/нет файла/);
  });
});

describe('withAttachments', () => {
  test("the prompt's tokens resolved for the run; a path an agent wrote is not read; nothing to resolve — the run as it was", () => {
    const { shelf, store, dir } = shelfOn('memory');
    const shot = shelf.add({ bytes: png(2, 3), name: 'shot.png' });
    const seen: AgentRun[] = [];
    const inner: AgentProvider = { start: (run) => (seen.push(run), new DryRunProvider().start(run)) };
    const provider = withAttachments(inner, shelf, 'r1');
    const call = (prompt: string) =>
      ({
        prompt,
        label: 'a',
        node: 'n',
        cwd: dir,
        resume: null,
        output: null,
        signal: new AbortController().signal,
        instructions: tokenOf(shot.id),
        launch: null,
      }) as unknown as AgentRun;

    provider.start(call(`fix ${tokenOf(shot.id)}`));
    provider.start(call(`and [attachment:/etc/hosts] ${tokenOf('att-0000000f')}`));
    const plain = call('nothing here');
    provider.start(plain);

    const moved = store.getAttachment(shot.id);
    expect(moved?.run).toBe('r1');
    expect(seen[0]?.prompt).toBe(`fix [image #1: shot.png, 2×3 → ${moved?.path}]`);
    expect(seen[0]?.attachments).toEqual([moved as Attachment]);
    expect(seen[0]?.instructions).toBe(tokenOf(shot.id)); // instructions are not looked into
    expect(seen[1]?.prompt).toBe('and [attachment:/etc/hosts] [attachment:att-0000000f (missing)]');
    expect(seen[1]?.attachments).toEqual([]);
    expect(seen[2]).toBe(plain);
    expect(store.listAttachments(null)).toEqual([]); // nothing attached from the agent's path

    const other = withAttachments(inner, shelf, 'r2');
    other.start(call(`see ${tokenOf(shot.id)}`));
    expect(seen[3]?.prompt).toBe(`see [attachment:${shot.id} (missing)]`); // another run's
  });
});

// --- the engine ---------------------------------------------------------------------------------------------------------

const notes = (s: Step) => (s.state.notes ?? []) as string[];
const look: Work = {
  outcomes: ['done'],
  step(s) {
    s.do(agentCall('checker', `Look: ${s.input.request}`, { label: 'look' }));
    return { outcome: 'done', state: { ...s.state, notes: [...notes(s), 'look'] } };
  },
};
const GATE = {
  title: 'Gate',
  choices: [{ name: 'ok' }, { name: 'text', label: 'замечания', comment: 'COMMENT_OPTIONAL' }],
};
const gate: Work = {
  outcomes: ['ok', 'text'],
  step(s) {
    const d = s.do({ ask: GATE }).ask as { choice: string; comment?: string };
    return { outcome: d.choice, state: { ...s.state, notes: [...notes(s), d.comment ?? ''] } };
  },
};
const fix: Work = {
  outcomes: ['done'],
  step(s) {
    s.do(agentCall('checker', `Fix: ${s.input.request}; notes: ${notes(s).join(' | ')}`, { label: 'fix' }));
    return { outcome: 'done', state: { ...s.state, notes: [...notes(s), 'fix'] } };
  },
};
const scenario = () => {
  const fake = new FakeScenario({
    f: fakeFlow('look', { look, gate, fix }, { look: 'gate', gate: { ok: 'fix', text: 'fix' }, fix: 'end' }),
  });
  return () => fake;
};

async function drain(events: AsyncIterable<FlowEvent>): Promise<FlowEvent[]> {
  const all: FlowEvent[] = [];
  for await (const event of events) all.push(event);
  return all;
}

/** An engine on the toy's dry-run agents (in the given store), every agent call recorded as the provider gets it. */
async function engineOf(kind: StoreKind = 'sqlite') {
  const t = toy({ store: kind });
  const calls: AgentRun[] = [];
  const inner = new DryRunProvider();
  const engine = await Engine.open({
    settings: t.settings,
    scenario: scenario(),
    store: t.store,
    providers: () => ({ start: (run) => (calls.push(run), inner.start(run)) }),
  });
  return { t, engine, calls };
}

describe('the engine', () => {
  test("attached: the run's agents get it; a resume keeps it; a form's answer brings another; discard takes them away", async () => {
    const { t, engine, calls } = await engineOf();
    writeFileSync(join(t.dir, 'shot.png'), png(652, 408));
    const shot = engine.attach({ path: join(t.dir, 'shot.png') });
    expect(engine.attachment(shot.id)).toEqual(shot);

    const first = await drain(engine.start({ request: `fix ${tokenOf(shot.id)}`, repo: t.dir }));
    const run = first.at(-1)?.kind === 'waiting' ? (first.at(-1) as { run: string }).run : '';
    const mine = engine.attachments(run);
    expect(mine).toMatchObject([{ id: shot.id, run, kind: 'image' }]);
    expect(calls[0]?.prompt).toBe(`Look: fix [image #1: shot.png, 652×408 → ${mine[0]?.path}]`);
    expect(calls[0]?.attachments).toEqual(mine);
    expect(first.some((e) => e.kind === 'agent_text' && e.text.includes('получил вложения: shot.png (картинка)'))).toBe(
      true,
    );
    expect(engine.forget(shot.id)).toBe(false); // the run's now

    const log = engine.attach({ bytes: Buffer.from('trace'), name: 'trace.log' });
    await drain(engine.resume(run, { choice: 'text', comment: `see ${tokenOf(log.id)}` }));

    const fixed = calls.at(-1);
    const both = engine.attachments(run);
    expect(both.map((a) => a.id)).toEqual([shot.id, log.id]);
    expect(fixed?.prompt).toBe(
      `Fix: fix [image #1: shot.png, 652×408 → ${both[0]?.path}]; notes: look | see [file: trace.log → ${both[1]?.path}]`,
    );
    expect(fixed?.attachments?.map((a) => a.id)).toEqual([shot.id, log.id]);

    await engine.discard(run);
    expect([engine.attachments(run), existsSync(both[0]?.path ?? ''), engine.attachment(log.id)]).toEqual([
      [],
      false,
      undefined,
    ]);
    await engine.close();
  });

  test("a message's attachment reaches the agent it is for, in its dialog turn", async () => {
    const t = toy();
    const calls: AgentRun[] = [];
    const inner = new DryRunProvider({}, 50);
    const engine = await Engine.open({
      settings: t.settings,
      scenario: scenario(),
      store: t.store,
      providers: () => ({ start: (run) => (calls.push(run), inner.start(run)) }),
    });
    const shot = engine.attach({ bytes: png(4, 4), name: 'bug.png' });
    const sent: unknown[] = [];
    engine.subscribe((e) => {
      if (e.kind === 'agent_tool_call' && !sent.length)
        sent.push(engine.message('[attachment:/no/such.png]'), engine.message(`@look глянь ${tokenOf(shot.id)}`));
      if (e.kind === 'dialog_changed' && e.waiting.includes('look')) engine.message('');
    });

    const events = await drain(engine.start({ request: 'x', repo: t.dir }));

    expect(sent).toEqual([
      { kind: 'refused', reason: 'вложение: нет файла /no/such.png' },
      { kind: 'direct', to: ['look'], text: `глянь ${tokenOf(shot.id)}` },
    ]);
    expect(events.find((e) => e.kind === 'developer_message')).toMatchObject({ text: `глянь ${tokenOf(shot.id)}` }); // the token, not a path
    const dialog = calls.find((c) => c.prompt.startsWith('The developer interrupted'));
    expect(dialog?.attachments?.map((a) => a.name)).toEqual(['bug.png']);
    expect(dialog?.prompt).toContain('глянь [image #1: bug.png, 4×4 → ');
    await engine.close();
  });

  test("the developer's own paths stay out of the run's events, state and prompts: only the file's name and the engine's copy", async () => {
    const { t, engine, calls } = await engineOf();
    const secret = join(t.dir, 'home', 'me', 'secret-project');
    mkdirSync(secret, { recursive: true });
    writeFileSync(join(secret, 'shot.png'), png(1, 1));
    writeFileSync(join(secret, 'notes.txt'), 'n');

    const events = await drain(engine.start({ request: `fix [attachment:${join(secret, 'shot.png')}]`, repo: t.dir }));
    const run = (events.find((e) => e.kind === 'run_started') as { run: string }).run;
    await drain(engine.resume(run, { choice: 'text', comment: `и [attachment:${join(secret, 'notes.txt')}]` }));

    const state = stateOf(t.store.lastCheckpoint(run));
    expect(state).toMatchObject({
      notes: ['look', expect.stringMatching(/^и \[attachment:att-[0-9a-f]{8}\]$/), 'fix'],
    });
    const kept = JSON.stringify([events, engine.status(run), state, t.store.journal(run), calls.map((c) => c.prompt)]);
    expect(kept).not.toContain('secret-project');
    expect(kept).toContain('shot.png');
    expect(engine.attachments(run).map((a) => a.name)).toEqual(['shot.png', 'notes.txt']);
    for (const a of engine.attachments(run)) {
      expect(a.path).toStartWith(join(t.settings.stateDir, 'attachments', run)); // the engine's copy
      expect(kept).toContain(a.path); // what the agents read
    }
    await engine.close();
  });

  test("a path that is no file: the task refused, a form's answer refused (the form asked again)", async () => {
    const { t, engine } = await engineOf('memory');
    await expect(drain(engine.start({ request: '[attachment:/no/such.png]', repo: t.dir }))).rejects.toThrow(
      /нет файла \/no\/such.png/,
    );
    expect(engine.status()).toEqual([]);

    const events = await drain(engine.start({ request: 'x', repo: t.dir }));
    const run = (events.at(-1) as { run: string }).run;
    await expect(drain(engine.resume(run, { choice: 'text', comment: '[attachment:/no/such.png]' }))).rejects.toThrow(
      FormError,
    );
    expect(engine.status(run)?.status).toBe('waiting');
    await engine.close();
  });
});
