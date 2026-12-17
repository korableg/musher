/** A promise settled from outside. */
export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

/** A promise to settle later; its rejection is never unhandled (whoever cares awaits it). */
export function deferred<T>(): Deferred<T> {
  const settling = Promise.withResolvers<T>();
  settling.promise.catch(() => undefined);
  return settling;
}

/** Resolves with null once the signal aborts: a race's way out of a read that would otherwise go on. */
export function aborted(signal: AbortSignal): Promise<null> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve(null);
    else signal.addEventListener('abort', () => resolve(null), { once: true });
  });
}

/**
 * A push-based async iterable: the writer pushes items as they come and closes it when it is done (a provider when its
 * run settles, a scenario's run session at its half-close). A reader that stops (`return`, `throw`) closes it too.
 */
export class EventQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiting: ((result: IteratorResult<T>) => void)[] = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const take = this.waiting.shift();
    if (take) take({ value: item, done: false });
    else this.items.push(item);
  }

  close(): void {
    this.closed = true;
    for (const take of this.waiting.splice(0)) take({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiting.push(resolve));
      },
      return: () => {
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
      throw: (error: unknown) => {
        this.close();
        return Promise.reject(error);
      },
    };
  }
}
