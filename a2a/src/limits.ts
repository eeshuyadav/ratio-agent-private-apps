export interface Limits {
  readonly writesPerMinute: number;
  readonly readsPerMinute: number;
  readonly streamsPerApp: number;
  readonly maxInFlight: number;
}

export const DEFAULT_LIMITS: Limits = { writesPerMinute: 60, readsPerMinute: 1200, streamsPerApp: 3, maxInFlight: 256 };

const WINDOW_MS = 60_000;

export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  private readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  take(key: string, perMinute: number): { ok: true } | { ok: false; retryAfterSeconds: number } {
    const now = this.now();
    let w = this.windows.get(key);
    if (!w || now - w.start >= WINDOW_MS) {
      w = { start: now, count: 0 };
      this.windows.set(key, w);
      if (this.windows.size > 10_000) for (const [k, v] of this.windows) if (now - v.start >= WINDOW_MS) this.windows.delete(k);
    }
    if (w.count >= perMinute) return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((w.start + WINDOW_MS - now) / 1000)) };
    w.count++;
    return { ok: true };
  }
}

export class StreamSlots {
  private readonly open = new Map<string, number>();

  take(key: string, cap: number): (() => void) | null {
    const n = this.open.get(key) ?? 0;
    if (n >= cap) return null;
    this.open.set(key, n + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.open.get(key) ?? 1) - 1;
      if (left <= 0) this.open.delete(key);
      else this.open.set(key, left);
    };
  }
}
