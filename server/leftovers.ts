import type { Vault } from "./connection";
import { CONNECTION_REPLACED, InfisicalError } from "./infisical";

export interface LeftoverResult {
  revoked: number;
  /** Revocations that failed, plus one when the list may be incomplete. */
  failed: number;
}

interface Check {
  /** The latest note for this vault. */
  note: number;
  /** When the check is due next. */
  due: number;
  /** The run under way, if any. */
  running: Promise<void> | null;
}

/**
 * Checks for sessions this host may have left active in Infisical, one per vault. A check is
 * noted when a connection starts (sessions an earlier run left behind) and after each session
 * request without a clear answer (Infisical may have created the session). Notes are numbered;
 * a check clears only the notes made before its list read began, so a request without an answer
 * during a check is looked for by the next one. A vault keeps its check when its connection is
 * replaced: its retired client, which only uses the access token it has, still looks. At stop,
 * every check still noted runs at once (`finish`), and the log says when one could not.
 */
export class LeftoverChecks {
  private readonly checks = new Map<Vault, Check>();
  private notes = 0;
  /** What `report` already said, so a stop says it once. */
  private readonly reported = new Set<string>();

  constructor(
    private readonly check: (vault: Vault, signal?: AbortSignal) => Promise<LeftoverResult>,
    private readonly now: () => number,
    /** How long after a failed check, or after a request without a clear answer, the next one runs. */
    private readonly retryMs: number,
    private readonly log: (message: string) => void,
    /** False once the vault's connection was replaced. */
    private readonly inUse: (vault: Vault) => boolean,
  ) {}

  /** A check for `vault`: at once, or after `retryMs` (Infisical may still be creating the session). */
  note(vault: Vault, when: "now" | "later"): void {
    const note = ++this.notes;
    const due = when === "now" ? this.now() : this.now() + this.retryMs;
    const check = this.checks.get(vault);
    if (check) {
      check.note = note;
      check.due = Math.max(check.due, due);
    } else {
      this.checks.set(vault, { note, due, running: null });
    }
    if (when === "now") void this.run(vault);
  }

  /** Runs the checks that are due. */
  tick(): void {
    for (const vault of this.checks.keys()) void this.run(vault);
  }

  /**
   * At stop: runs every check still noted at once, due or not, within `signal`, then drops them.
   * When one could not finish, the log says so: for `current`, the vault of the connection in use,
   * the next start's check finds what is left; for a replaced connection, its sessions may stay.
   */
  async finish(signal: AbortSignal, current: Vault | null): Promise<void> {
    const runs = [...this.checks].map(async ([vault, check]) => {
      if (check.running) await check.running;
      if (this.checks.get(vault) === check) await this.run(vault, signal);
    });
    await untilAborted(Promise.all(runs), signal);
    this.report(current);
    this.checks.clear();
  }

  /** Says once what checks are still noted, as `finish` does; for a stop that ran out of time. */
  report(current: Vault | null): void {
    const left = [...this.checks.keys()];
    const say = (key: string, message: string) => {
      if (this.reported.has(key)) return;
      this.reported.add(key);
      this.log(message);
    };
    if (current && left.includes(current)) {
      say(
        "current",
        "not every session a request without an answer or an earlier run may have left active in Infisical was " +
          "looked for before the stop; the next start's check for leftovers revokes them",
      );
    }
    if (left.some((v) => v !== current)) {
      say(
        "previous",
        "not every session the previous Infisical connection may have left active was looked for before the stop; " +
          "they may stay active until they expire",
      );
    }
  }

  /** Runs the check for `vault` when it is due; with `signal` (at stop), at once and within it. */
  private run(vault: Vault, signal?: AbortSignal): Promise<void> {
    const check = this.checks.get(vault);
    if (!check || check.running || (!signal && this.now() < check.due)) return Promise.resolve();
    // Notes up to here were made before the list read begins.
    const covers = this.notes;
    const retry = () => (check.due = this.now() + this.retryMs);
    const running = this.check(vault, signal)
      .then((r) => {
        if (r.revoked > 0) this.log(`revoked ${r.revoked} session(s) left over from an earlier run`);
        if (r.failed === 0 && check.note <= covers) this.drop(vault, check);
        else retry();
      })
      .catch((error: Error) => {
        if (!this.inUse(vault) && cannotLogIn(error)) {
          this.log(
            "could not check for sessions the previous Infisical connection may have left active; they may stay " +
              `active until they expire: ${error.message}`,
          );
          this.drop(vault, check);
          return;
        }
        this.log(`could not check for leftover sessions: ${error.message}`);
        retry();
      })
      .finally(() => {
        check.running = null;
      });
    check.running = running;
    return running;
  }

  private drop(vault: Vault, check: Check): void {
    if (this.checks.get(vault) === check) this.checks.delete(vault);
  }
}

/** The client cannot get an access token again: retired, or its credentials are refused. */
function cannotLogIn(error: Error): boolean {
  return (
    error instanceof InfisicalError &&
    (error.code === CONNECTION_REPLACED || error.status === 401 || error.status === 403)
  );
}

/** Resolves when `work` settles or `signal` aborts, whichever comes first. */
function untilAborted(work: Promise<unknown>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
    work.then(done, done);
  });
}
