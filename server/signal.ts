/** An abort signal that fires after `ms`; the timer does not keep the process alive. */
export function timeoutSignal(ms: number): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  (timer as { unref?: () => void }).unref?.();
  return controller.signal;
}

/**
 * A signal that fires when any of `signals` does, and `release` to take its listeners off them
 * again. Call `release` when the work is done: a signal that lives as long as the plugin would
 * otherwise collect one listener per call.
 */
export function anySignal(signals: readonly (AbortSignal | undefined)[]): { signal: AbortSignal; release(): void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const sources = signals.filter((s): s is AbortSignal => s !== undefined);
  for (const s of sources) {
    if (s.aborted) controller.abort();
    else s.addEventListener("abort", abort, { once: true });
  }
  return {
    signal: controller.signal,
    release: () => {
      for (const s of sources) s.removeEventListener("abort", abort);
    },
  };
}
