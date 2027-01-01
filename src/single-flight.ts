/**
 * Shares one in-flight task per key, so concurrent callers (for example several requests that find
 * the same token expired) start one slow operation instead of one each. The shared task never
 * receives a caller's signal: one caller giving up must not fail the others. Each caller's own
 * signal only stops that caller waiting.
 */
export class SingleFlight<K, V> {
  private readonly pending = new Map<K, Promise<V>>();

  run(key: K, task: () => Promise<V>, signal?: AbortSignal): Promise<V> {
    signal?.throwIfAborted();
    let shared = this.pending.get(key);
    if (!shared) {
      shared = task().finally(() => { if (this.pending.get(key) === shared) this.pending.delete(key); });
      // Every caller may have given up; the rejection is still observed by whoever awaits it.
      shared.catch(() => {});
      this.pending.set(key, shared);
    }
    return signal ? abortable(shared, signal) : shared;
  }
}

function abortable<V>(promise: Promise<V>, signal: AbortSignal): Promise<V> {
  return new Promise<V>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}
