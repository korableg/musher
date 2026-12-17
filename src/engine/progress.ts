import type { ZodType } from 'zod';
import type { Decision, FormRequest } from '../flow/form.ts';
import {
  NodeFailure,
  type AgentCall,
  type AgentCallKey,
  type AgentReply,
  type Effect,
  type NodeProgress,
} from '../flow/node.ts';
import type { RunLease } from './lease.ts';
import type { Redactor } from './redact.ts';
import type { JournalBody } from './store.ts';

interface SavedCall {
  session?: string | null;
  reply?: AgentReply<unknown>;
}

export interface SavedAsk {
  form: FormRequest;
  decision?: Decision;
}

function callKey({ label, ordinal }: AgentCallKey): string {
  return `agent-call:${JSON.stringify([label, ordinal])}`;
}

/** Replay data for one visit. All writes, including early session callbacks, check the lease in their transaction. */
export class RunProgress implements NodeProgress {
  constructor(
    private readonly lease: RunLease,
    private readonly node: string,
    private readonly redact: Redactor,
  ) {}

  get<T>(key: string, schema: ZodType<T>): T | undefined {
    const value = this.read(`node:${key}`);
    this.redact.assertSafe(value);
    return value === undefined ? undefined : schema.parse(value);
  }

  set(key: string, value: unknown): void {
    this.redact.assertSafe([key, value]);
    this.save(`node:${key}`, value);
  }

  decision(key: string): Decision | undefined {
    const saved = this.read(key) as SavedAsk | undefined;
    this.redact.assertSafe([saved?.form, saved?.decision]);
    return saved?.decision;
  }

  agent(call: AgentCall): SavedCall | undefined {
    this.redact.assertSafe(call.label);
    const saved = this.readCall(callKey(call));
    if (saved) return saved;
    const legacy = call.ordinal === 1 ? call.label : `${call.label}#${call.ordinal}`;
    const old = this.readCall(`agent:${legacy}`);
    // A literal "x#2" and the second "x" shared a slot. Guessing can silently replay someone else's result.
    if (old && (call.unorderedLegacy || /#(?:[2-9]|[1-9]\d+)$/.test(legacy))) {
      throw new NodeFailure(`ambiguous legacy agent progress for ${JSON.stringify(legacy)}: start a new run`);
    }
    return old;
  }

  /** A rejected credential is reported on the awaited answer. Storage or ownership failures propagate at once. */
  session(call: AgentCallKey, session: string): boolean {
    try {
      this.redact.assertSafe(session);
    } catch {
      return false;
    }
    this.save(callKey(call), { session } satisfies SavedCall);
    return true;
  }

  answer(
    call: AgentCallKey,
    reply: AgentReply<unknown>,
    body: Extract<JournalBody, { kind: 'agent' }>,
    unsafeSession: boolean,
  ): void {
    try {
      if (unsafeSession) throw new NodeFailure('agent session contains a registered credential');
      this.redact.assertSafe([reply.value, reply.text, reply.sessionId]);
    } catch (error) {
      this.journal(body); // keep only the masked diagnostic for a refused answer
      throw error;
    }
    const { id, store } = this.lease;
    this.lease.write(() => {
      store.setProgress(id, this.node, callKey(call), { session: reply.sessionId, reply } satisfies SavedCall);
      this.append(body);
    });
  }

  journal(body: JournalBody): void {
    this.lease.write(() => this.append(body));
  }

  private append(body: JournalBody): void {
    const { id, store } = this.lease;
    store.appendJournal(id, [{ node: this.node, body: this.redact.journal(body) }]);
  }

  async effect<T>(key: string, op: Effect<T>): Promise<T> {
    const { id, store } = this.lease;
    this.redact.assertSafe(key);
    const known = store.getEffect(id, key);
    this.redact.assertSafe(known?.result);
    if (known?.status === 'done') return known.result as T;
    let found: T | undefined;
    if (known?.status === 'intent') found = await op.check();
    else this.lease.write(() => store.setEffect(id, key, { status: 'intent', result: null }));
    this.lease.assertOwned();
    const result = found === undefined ? await op.perform() : found;
    this.redact.assertSafe(result);
    this.lease.write(() => store.setEffect(id, key, { status: 'done', result }));
    return result;
  }

  private readCall(key: string): SavedCall | undefined {
    const saved = this.read(key) as SavedCall | undefined;
    this.redact.assertSafe([saved?.session, saved?.reply?.value, saved?.reply?.text, saved?.reply?.sessionId]);
    return saved;
  }

  private read(key: string): unknown {
    return this.lease.store.getProgress(this.lease.id, this.node, key);
  }

  private save(key: string, value: unknown): void {
    const { id, store } = this.lease;
    this.lease.write(() => store.setProgress(id, this.node, key, value));
  }
}
