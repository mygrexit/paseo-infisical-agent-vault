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
  running: boolean;
}

/**
 * Checks for sessions this host may have left active in Infisical, one per vault. A check is
 * noted when a connection starts (sessions an earlier run left behind) and after each session
 * request without a clear answer (Infisical may have created the session). Notes are numbered;
 * a check clears only the notes made before its list read began, so a request without an answer
 * during a check is looked for by the next one. A vault keeps its check when its connection is
 * replaced: its retired client, which only uses the access token it has, still looks.
 */
export class LeftoverChecks {
  private readonly checks = new Map<Vault, Check>();
  private notes = 0;

  constructor(
    private readonly check: (vault: Vault) => Promise<LeftoverResult>,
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
      this.checks.set(vault, { note, due, running: false });
    }
    if (when === "now") this.run(vault);
  }

  /** Runs the checks that are due. */
  tick(): void {
    for (const vault of this.checks.keys()) this.run(vault);
  }

  /** Drops every check, at stop. */
  clear(): void {
    this.checks.clear();
  }

  private run(vault: Vault): void {
    const check = this.checks.get(vault);
    if (!check || check.running || this.now() < check.due) return;
    check.running = true;
    // Notes up to here were made before the list read begins.
    const covers = this.notes;
    const retry = () => (check.due = this.now() + this.retryMs);
    void this.check(vault)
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
        check.running = false;
      });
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
