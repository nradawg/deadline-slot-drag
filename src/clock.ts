/**
 * Time source for the pool.
 *
 * The pool reads the current instant and arms timers exclusively through this
 * interface so a test can drive an entire run without waiting for wall clock
 * time. That is not a convenience: a deadline test that sleeps for real is a
 * test whose result depends on how loaded the machine is, and the whole point
 * of this module is that a loaded machine produces numbers that look fine.
 */

import { DeadlinePoolError } from './errors.js';

export type CancelTimer = () => void;

export interface Clock {
  /** Milliseconds since some fixed origin. Only differences are meaningful. */
  now(): number;
  /** Run `fn` after at least `delayMs`. The returned function cancels it. */
  setTimer(delayMs: number, fn: () => void): CancelTimer;
}

/**
 * The two timer globals are reached through `globalThis` with a narrow local
 * type rather than imported from `@types/node`, because this package ships
 * with zero dependencies of any kind, including type-only ones. Anything that
 * provides `setTimeout` and `clearTimeout` (Node, Deno, Bun, a browser) works.
 */
const timerHost = globalThis as unknown as {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

export const systemClock: Clock = {
  now(): number {
    return Date.now();
  },
  setTimer(delayMs: number, fn: () => void): CancelTimer {
    const handle = timerHost.setTimeout(fn, delayMs);
    return () => {
      timerHost.clearTimeout(handle);
    };
  },
};

interface ScheduledTimer {
  readonly at: number;
  readonly seq: number;
  readonly fn: () => void;
  cancelled: boolean;
}

/**
 * A clock whose time only moves when the test moves it.
 *
 * Timers are kept in a list sorted by fire instant with insertion order as the
 * tie break. Ties are common and their order is load bearing: when a slot is
 * released and a queued case is granted in the same millisecond, the release
 * has to be observed first or the pool briefly appears to be over capacity.
 * A heap keyed only on the instant would leave that ordering to chance.
 */
export class VirtualClock implements Clock {
  #current: number;
  #seq = 0;
  #timers: ScheduledTimer[] = [];

  constructor(startAt = 0) {
    if (!Number.isFinite(startAt)) {
      throw new DeadlinePoolError(
        'invalid-clock',
        `A VirtualClock must start at a finite instant, and it was given ${String(startAt)}. ` +
          'Every duration this module reports is a difference between two readings of the clock, ' +
          'so a non finite start makes every one of those differences non finite as well. ' +
          'Pass a finite number of milliseconds, or omit the argument to start at zero.',
      );
    }
    this.#current = startAt;
  }

  now(): number {
    return this.#current;
  }

  setTimer(delayMs: number, fn: () => void): CancelTimer {
    // A negative delay is clamped to zero rather than refused because the pool
    // legitimately computes a remaining budget that has already elapsed, and
    // the correct response there is to fire immediately, not to crash.
    const at = this.#current + Math.max(0, delayMs);
    const timer: ScheduledTimer = { at, seq: this.#seq++, fn, cancelled: false };
    this.#timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  }

  /** Number of timers that are still armed. */
  get pending(): number {
    return this.#timers.filter((t) => !t.cancelled).length;
  }

  /** The instant of the earliest armed timer, or null when nothing is armed. */
  get nextTimerAt(): number | null {
    let earliest: number | null = null;
    for (const timer of this.#timers) {
      if (timer.cancelled) continue;
      if (earliest === null || timer.at < earliest) earliest = timer.at;
    }
    return earliest;
  }

  async advance(ms: number): Promise<void> {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new DeadlinePoolError(
        'invalid-clock',
        `VirtualClock.advance was asked to move time by ${String(ms)} milliseconds. ` +
          'Time in this module is required to be non decreasing, because the pool computes ' +
          'queue wait and service time as differences and a backwards step turns them negative. ' +
          'Pass a finite value of zero or more.',
      );
    }
    return this.advanceTo(this.#current + ms);
  }

  async advanceTo(target: number): Promise<void> {
    if (!Number.isFinite(target) || target < this.#current) {
      throw new DeadlinePoolError(
        'invalid-clock',
        `VirtualClock.advanceTo was asked to move to ${String(target)} while the clock reads ` +
          `${this.#current}. Time is required to be non decreasing. Advance to a later instant, ` +
          'or construct a fresh VirtualClock if you meant to start a new scenario.',
      );
    }
    for (;;) {
      const next = this.#earliestDue(target);
      if (next === null) break;
      this.#current = next.at;
      next.cancelled = true;
      next.fn();
      await drainMicrotasks();
    }
    this.#current = target;
    await drainMicrotasks();
    this.#timers = this.#timers.filter((t) => !t.cancelled);
  }

  #earliestDue(target: number): ScheduledTimer | null {
    let best: ScheduledTimer | null = null;
    for (const timer of this.#timers) {
      if (timer.cancelled || timer.at > target) continue;
      if (best === null || timer.at < best.at || (timer.at === best.at && timer.seq < best.seq)) {
        best = timer;
      }
    }
    return best;
  }
}

/**
 * Let already scheduled promise continuations run before time moves again.
 *
 * Everything the pool does after a timer fires is promise based, so there are
 * no macrotasks to wait for and a bounded chain of microtask turns is enough.
 * The bound exists so a task that resolves a promise inside a `then` inside a
 * `then` forever cannot make `advance` hang instead of returning.
 */
async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 64; i++) {
    await Promise.resolve();
  }
}
