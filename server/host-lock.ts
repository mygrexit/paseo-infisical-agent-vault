/**
 * The host-level lock around sessions. Launches hold it shared; changes that must not interleave
 * with them (connection change, credential change, panel revoke, stop) hold it exclusively. An
 * exclusive holder waits for every shared lease to end and keeps new ones out until it is done;
 * exclusive holders run one after another, in the order they asked. Waiters are served in order,
 * so a waiting exclusive holder is not overtaken by later launches.
 */
export class HostLock {
  private holders = 0;
  private exclusiveHeld = false;
  private readonly waiting: Array<{ exclusive: boolean; grant: () => void }> = [];

  /**
   * Waits for a shared lease. When `signal` aborts first, the request leaves the queue and the
   * promise rejects with `LockWaitAbortedError`; nothing was held then.
   */
  shared(signal?: AbortSignal): Promise<Lease> {
    if (signal?.aborted) return Promise.reject(new LockWaitAbortedError());
    if (!this.exclusiveHeld && this.waiting.length === 0) return Promise.resolve(this.grant());
    return new Promise<Lease>((resolve, reject) => {
      const waiter = {
        exclusive: false,
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve(this.grant());
        },
      };
      const onAbort = () => {
        const i = this.waiting.indexOf(waiter);
        if (i >= 0) this.waiting.splice(i, 1);
        this.pump();
        reject(new LockWaitAbortedError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiting.push(waiter);
    });
  }

  /** Runs `work` alone: after every shared lease ended, before any later lease or exclusive run. */
  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.exclusiveHeld || this.holders > 0 || this.waiting.length > 0) {
      await new Promise<void>((resolve) => this.waiting.push({ exclusive: true, grant: resolve }));
    }
    this.exclusiveHeld = true;
    try {
      return await work();
    } finally {
      this.exclusiveHeld = false;
      this.pump();
    }
  }

  /** @internal */
  grant(): Lease {
    this.holders++;
    return new Lease(this);
  }

  /** @internal */
  release(): void {
    this.holders--;
    if (this.holders === 0) this.pump();
  }

  private pump(): void {
    while (!this.exclusiveHeld && this.waiting.length > 0) {
      const head = this.waiting[0];
      if (head.exclusive) {
        if (this.holders > 0) return;
        this.waiting.shift();
        // Marked held at once, so nothing slips in before the holder resumes.
        this.exclusiveHeld = true;
        head.grant();
        return;
      }
      this.waiting.shift();
      head.grant();
    }
  }
}

/** A shared hold on the host lock. */
export class Lease {
  private held = true;
  private readonly lock: HostLock;

  constructor(lock: HostLock) {
    this.lock = lock;
  }

  get active(): boolean {
    return this.held;
  }

  /**
   * A second lease on the same hold, granted at once even while an exclusive holder waits, for
   * work that may outlive the caller's lease (a session fetch the launch stops waiting for).
   * Throws once this lease has ended.
   */
  fork(): Lease {
    if (!this.held) throw new LeaseEndedError();
    return this.lock.grant();
  }

  release(): void {
    if (!this.held) return;
    this.held = false;
    this.lock.release();
  }
}

export class LockWaitAbortedError extends Error {
  constructor() {
    super("Gave up waiting for the host lock");
    this.name = "LockWaitAbortedError";
  }
}

export class LeaseEndedError extends Error {
  constructor() {
    super("The start ran out of time");
    this.name = "LeaseEndedError";
  }
}

/** Runs work one item at a time, in the order it was handed in. */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(work: () => Promise<T> | T): Promise<T> {
    const next = this.tail.then(work);
    this.tail = next.catch(() => undefined);
    return next;
  }

  /** Resolves once everything handed in so far has run. */
  async idle(): Promise<void> {
    await this.tail;
  }
}
