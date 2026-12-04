const noop = () => undefined;

/**
 * A read that callers share, such as the service list or the proxy's CA. Reads never overlap, so
 * a result is never replaced by one that began earlier. `any()` joins a read under way; `latest()`
 * gives a read that begins after the call: a new one, or the one queued behind the read under way,
 * shared by everyone who asks while it waits.
 */
export class SharedRead<T> {
  private running: Promise<T> | null = null;
  private queued: Promise<T> | null = null;

  constructor(private readonly read: () => Promise<T>) {}

  /** A read is under way or queued. */
  get busy(): boolean {
    return this.running !== null || this.queued !== null;
  }

  any(): Promise<T> {
    return this.queued ?? this.running ?? this.begin();
  }

  latest(): Promise<T> {
    if (this.queued) return this.queued;
    if (!this.running) return this.begin();
    const queued: Promise<T> = this.running.then(noop, noop).then(() => {
      this.queued = null;
      return this.begin();
    });
    this.queued = queued;
    return queued;
  }

  /** Resolves once no read is under way or queued, whatever their outcome. */
  async settled(): Promise<void> {
    for (let next = this.queued ?? this.running; next; next = this.queued ?? this.running) {
      await next.catch(noop);
    }
  }

  private begin(): Promise<T> {
    const running: Promise<T> = this.read().finally(() => {
      if (this.running === running) this.running = null;
    });
    this.running = running;
    return running;
  }
}
