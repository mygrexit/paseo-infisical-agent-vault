import { timeoutSignal } from "./signal";
import type { CatalogService } from "../shared/rpc";

export interface CatalogSnapshot {
  services: CatalogService[];
  fetchedAt: number | null;
  error: string | null;
}

/**
 * Caches the services granted to the plugin's identity. Infisical allows 60 reads per minute, so
 * readers share one cached list and one fetch in flight.
 */
export class Catalog {
  private services: CatalogService[] = [];
  private fetchedAt: number | null = null;
  private error: string | null = null;
  private inFlight: Promise<CatalogService[]> | null = null;

  constructor(
    private readonly load: (signal?: AbortSignal) => Promise<CatalogService[]>,
    private readonly now: () => number = Date.now,
    private readonly timeoutMs = 15_000,
  ) {}

  snapshot(): CatalogSnapshot {
    return { services: this.services, fetchedAt: this.fetchedAt, error: this.error };
  }

  /** Returns a list no older than `maxAgeMs`, fetching when needed. Throws when none is available. */
  async get(maxAgeMs: number): Promise<CatalogService[]> {
    if (this.fetchedAt !== null && this.now() - this.fetchedAt <= maxAgeMs) return this.services;
    return this.refresh();
  }

  /** Shared by all callers, so it runs on its own time limit rather than one caller's signal. */
  async refresh(): Promise<CatalogService[]> {
    if (!this.inFlight) {
      this.inFlight = this.load(timeoutSignal(this.timeoutMs))
        .then((services) => {
          this.services = services;
          this.fetchedAt = this.now();
          this.error = null;
          return services;
        })
        .catch((error: unknown) => {
          this.error = (error as Error).message;
          throw error;
        })
        .finally(() => {
          this.inFlight = null;
        });
    }
    return this.inFlight;
  }
}
