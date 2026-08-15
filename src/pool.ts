/**
 * A bounded worker pool with per case deadlines, where the deadline is armed
 * at the moment a slot is granted and a slot is not considered returned until
 * the work that held it actually stops.
 *
 * Both halves of that sentence are corrections of the obvious implementation.
 */

import { type Clock, systemClock } from './clock.js';
import {
  DeadlinePoolError,
  describe,
  requireNonNegativeInteger,
  requireNonNegativeNumber,
  requirePositiveInteger,
  requirePositiveNumber,
} from './errors.js';

export type CaseStatus = 'completed' | 'failed' | 'timed-out' | 'expired-in-queue' | 'starved';

/**
 * Which budget ran out. Keeping this separate from the status is the point:
 * `timed-out` with charge `service` is a slow provider, and `timed-out` with
 * charge `total` is a case that was fine but arrived late at the front of the
 * queue. Collapsing them into one number is how a capacity problem gets
 * written up as a model latency problem.
 */
export type DeadlineCharge = 'service' | 'total' | 'queue' | 'none';

export type ReleaseCause = 'task' | 'force';

export interface CaseRecord {
  readonly caseId: string;
  readonly status: CaseStatus;
  readonly charge: DeadlineCharge;
  /** When `submit` accepted the case. */
  readonly admittedAt: number;
  /** When a slot was granted, or null when the case never got one. */
  readonly grantedAt: number | null;
  /** When the outcome was handed back to the caller. */
  readonly settledAt: number;
  /** When the slot actually became reusable, or null while still held. */
  readonly releasedAt: number | null;
  readonly releasedBy: ReleaseCause | null;
  /** Time spent waiting for a slot. Never charged against the service budget. */
  readonly queueWaitMs: number;
  /** Time the case spent holding a slot before its outcome was recorded. */
  readonly serviceMs: number;
  readonly totalMs: number;
  /** The budget the case actually received, which shrinks under a total deadline. */
  readonly serviceBudgetMs: number | null;
  /** True when the outcome was reported while the work was still running. */
  readonly abandoned: boolean;
  /** grantedAt to releasedAt, the real occupancy of the slot. */
  readonly slotHeldMs: number | null;
  /**
   * settledAt to releasedAt: capacity consumed after the pool had already told
   * the caller this case was over. Zero for anything that stopped on time,
   * null while an abandoned case is still running.
   */
  readonly dragMs: number | null;
}

export type CaseOutcome<T> =
  | { readonly status: 'completed'; readonly caseId: string; readonly value: T; readonly record: CaseRecord }
  | { readonly status: 'failed'; readonly caseId: string; readonly error: unknown; readonly record: CaseRecord }
  | {
      readonly status: 'timed-out';
      readonly caseId: string;
      readonly charge: 'service' | 'total';
      readonly record: CaseRecord;
    }
  | { readonly status: 'expired-in-queue'; readonly caseId: string; readonly record: CaseRecord }
  | { readonly status: 'starved'; readonly caseId: string; readonly record: CaseRecord };

/**
 * Cancellation is expressed with a local type rather than the platform
 * `AbortSignal` so that this package needs no ambient DOM or Node types.
 * `linkAbortController` bridges to a real controller in one call for callers
 * who need to hand a signal to `fetch`.
 */
export interface CaseSignal {
  readonly aborted: boolean;
  readonly reason: string | null;
  /** Register a listener. Returns a function that removes it. */
  onAbort(listener: (reason: string) => void): () => void;
}

export interface CaseContext {
  readonly caseId: string;
  readonly admittedAt: number;
  readonly grantedAt: number;
  /** The instant this case will be abandoned if it has not settled. */
  readonly deadlineAt: number;
  /** deadlineAt minus grantedAt, which is what the case actually gets to spend. */
  readonly budgetMs: number;
  /** How long the case waited for this slot. Reported, never deducted. */
  readonly queueWaitMs: number;
  readonly signal: CaseSignal;
}

export type CaseTask<T> = (context: CaseContext) => T | Promise<T>;

export interface AbandonEvent {
  readonly caseId: string;
  readonly at: number;
  readonly charge: 'service' | 'total';
  readonly heldSlots: number;
  readonly effectiveConcurrency: number;
}

export interface CapacityEvent {
  readonly at: number;
  readonly heldSlots: number;
  readonly effectiveConcurrency: number;
  readonly nominalConcurrency: number;
}

export interface DeadlinePoolOptions {
  /** Slot count. The pool never grants more than this many at once. */
  concurrency: number;
  /** Budget charged from slot grant. This is the number people mean by "timeout". */
  serviceDeadlineMs: number;
  /** Optional end to end budget charged from admission, covering wait and service. */
  totalDeadlineMs?: number;
  /** Optional cap on queue wait alone. A case waiting longer is dropped unstarted. */
  queueDeadlineMs?: number;
  /**
   * The smallest service budget worth granting. A case that would reach the
   * front of the queue with less than this left under `totalDeadlineMs` is
   * reported as starved rather than started and killed moments later.
   */
  minServiceMs?: number;
  maxQueueDepth?: number;
  /**
   * Refuse new submissions once abandoned work has eaten the pool down below
   * this many usable slots. Defaults to 1, which refuses only when every slot
   * is held by work the pool has already given up on.
   */
  minEffectiveConcurrency?: number;
  clock?: Clock;
  onAbandon?: (event: AbandonEvent) => void;
  onCapacityChange?: (event: CapacityEvent) => void;
}

export interface PoolStats {
  readonly nominalConcurrency: number;
  readonly effectiveConcurrency: number;
  readonly running: number;
  readonly queued: number;
  readonly heldByAbandoned: number;
  readonly admitted: number;
  readonly settled: number;
  readonly released: number;
  readonly clockRegressions: number;
  readonly closed: boolean;
}

class SignalSource implements CaseSignal {
  #aborted = false;
  #reason: string | null = null;
  #listeners = new Set<(reason: string) => void>();

  get aborted(): boolean {
    return this.#aborted;
  }

  get reason(): string | null {
    return this.#reason;
  }

  onAbort(listener: (reason: string) => void): () => void {
    if (this.#aborted && this.#reason !== null) {
      listener(this.#reason);
      return () => {};
    }
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  abort(reason: string): void {
    if (this.#aborted) return;
    this.#aborted = true;
    this.#reason = reason;
    for (const listener of [...this.#listeners]) {
      // A listener that throws must not stop the other listeners from running
      // and must not escape into the timer callback that triggered the abort,
      // where nothing is positioned to catch it.
      try {
        listener(reason);
      } catch {
        /* deliberately ignored: see comment above */
      }
    }
    this.#listeners.clear();
  }
}

/** Bridge a CaseSignal onto a platform AbortController. */
export function linkAbortController(
  signal: CaseSignal,
  controller: { abort(reason?: unknown): void },
): () => void {
  return signal.onAbort((reason) => {
    controller.abort(reason);
  });
}

interface Entry<T> {
  readonly caseId: string;
  readonly task: CaseTask<T>;
  readonly admittedAt: number;
  readonly signal: SignalSource;
  readonly resolve: (outcome: CaseOutcome<T>) => void;
  grantedAt: number | null;
  settledAt: number | null;
  releasedAt: number | null;
  releasedBy: ReleaseCause | null;
  status: CaseStatus | null;
  charge: DeadlineCharge;
  serviceBudgetMs: number | null;
  timeoutCharge: 'service' | 'total';
  abandoned: boolean;
  cancelQueueTimer: (() => void) | null;
  cancelDeadlineTimer: (() => void) | null;
}

export class DeadlinePool {
  readonly #concurrency: number;
  readonly #serviceDeadlineMs: number;
  readonly #totalDeadlineMs: number | null;
  readonly #queueDeadlineMs: number | null;
  readonly #minServiceMs: number;
  readonly #maxQueueDepth: number | null;
  readonly #minEffectiveConcurrency: number;
  readonly #clock: Clock;
  readonly #onAbandon: ((event: AbandonEvent) => void) | null;
  readonly #onCapacityChange: ((event: CapacityEvent) => void) | null;

  // `unknown` is the element type because a single pool holds cases with
  // different result types. The public surface is generic per submission and
  // the outcome is resolved through a per entry resolver captured at submit,
  // so no unsound value ever crosses back out.
  readonly #queue: Entry<unknown>[] = [];
  readonly #running = new Map<string, Entry<unknown>>();
  readonly #held = new Map<string, Entry<unknown>>();
  readonly #entries = new Map<string, Entry<unknown>>();
  readonly #order: string[] = [];
  readonly #drainWaiters: (() => void)[] = [];

  #lastNow: number;
  #clockRegressions = 0;
  #closed = false;
  #pumping = false;
  #pumpAgain = false;

  constructor(options: DeadlinePoolOptions) {
    if (typeof options !== 'object' || options === null) {
      throw new DeadlinePoolError(
        'invalid-options',
        `A DeadlinePool needs an options object and it was given ${describe(options)}. ` +
          'At minimum it needs concurrency and serviceDeadlineMs, because a pool with an ' +
          'unstated slot count and an unstated budget cannot report either one honestly.',
      );
    }

    this.#concurrency = requirePositiveInteger(
      'concurrency',
      options.concurrency,
      'It is the number of cases that may hold a slot at once, so a fractional or zero ' +
        'slot count describes a pool that either cannot run anything or cannot be reasoned about.',
    );

    this.#serviceDeadlineMs = requirePositiveNumber(
      'serviceDeadlineMs',
      options.serviceDeadlineMs,
      'It is the budget a case gets after it is granted a slot, measured from the grant and ' +
        'not from admission, so queue wait can never eat into it.',
    );

    this.#totalDeadlineMs =
      options.totalDeadlineMs === undefined
        ? null
        : requirePositiveNumber(
            'totalDeadlineMs',
            options.totalDeadlineMs,
            'It is the end to end budget covering queue wait plus service, and it is optional ' +
              'precisely because most callers want the service budget alone.',
          );

    this.#queueDeadlineMs =
      options.queueDeadlineMs === undefined
        ? null
        : requirePositiveNumber(
            'queueDeadlineMs',
            options.queueDeadlineMs,
            'It caps waiting alone, so a case that never reached a worker is reported as a ' +
              'queue expiry rather than as a provider timeout it never reached.',
          );

    this.#minServiceMs = requireNonNegativeNumber(
      'minServiceMs',
      options.minServiceMs ?? 0,
      'It is the smallest service budget worth granting under a total deadline, below which ' +
        'the case is reported as starved instead of being started and killed immediately.',
    );

    if (this.#minServiceMs > this.#serviceDeadlineMs) {
      throw new DeadlinePoolError(
        'invalid-options',
        `minServiceMs is ${this.#minServiceMs} but serviceDeadlineMs is only ${this.#serviceDeadlineMs}, ` +
          'so no case could ever be granted a budget large enough to satisfy the floor and every ' +
          'submission would be reported as starved. Lower minServiceMs or raise serviceDeadlineMs.',
      );
    }

    if (this.#totalDeadlineMs !== null && this.#totalDeadlineMs <= this.#minServiceMs) {
      throw new DeadlinePoolError(
        'invalid-options',
        `totalDeadlineMs is ${this.#totalDeadlineMs} and minServiceMs is ${this.#minServiceMs}, ` +
          'so even a case granted a slot the instant it was admitted would fall under the service ' +
          'floor and be reported as starved. Raise totalDeadlineMs above minServiceMs.',
      );
    }

    this.#maxQueueDepth =
      options.maxQueueDepth === undefined
        ? null
        : requireNonNegativeInteger(
            'maxQueueDepth',
            options.maxQueueDepth,
            'It bounds how many cases may be waiting at once. Leaving it unset means an ' +
              'unbounded queue, which is a valid choice for a benchmark and a poor one in production.',
          );

    this.#minEffectiveConcurrency = requireNonNegativeInteger(
      'minEffectiveConcurrency',
      options.minEffectiveConcurrency ?? 1,
      'It is the usable slot count below which the pool stops accepting work. The default of one ' +
        'refuses only when every slot is held by abandoned work, at which point queueing more ' +
        'cases produces timeouts that describe the harness rather than the system under test.',
    );

    if (this.#minEffectiveConcurrency > this.#concurrency) {
      throw new DeadlinePoolError(
        'invalid-options',
        `minEffectiveConcurrency is ${this.#minEffectiveConcurrency} but the pool only has ` +
          `${this.#concurrency} slots in total, so the guard would refuse the very first submission. ` +
          'Set it to at most the concurrency, or leave it unset to get the default of one.',
      );
    }

    const clock = options.clock ?? systemClock;
    if (typeof clock.now !== 'function' || typeof clock.setTimer !== 'function') {
      throw new DeadlinePoolError(
        'invalid-clock',
        `The clock passed to DeadlinePool must provide now() and setTimer(), and it was ${describe(clock)}. ` +
          'Use the exported systemClock in production, or a VirtualClock in tests so a deadline ' +
          'test does not depend on how busy the machine happens to be.',
      );
    }
    this.#clock = clock;

    const start = clock.now();
    if (!Number.isFinite(start)) {
      throw new DeadlinePoolError(
        'invalid-clock',
        `The clock returned ${describe(start)} from now() when the pool was constructed. ` +
          'Every duration in the report is a difference between two of those readings, so a non ' +
          'finite reading would make queue wait, service time and drag all non finite too.',
      );
    }
    this.#lastNow = start;

    this.#onAbandon = options.onAbandon ?? null;
    this.#onCapacityChange = options.onCapacityChange ?? null;
  }

  /**
   * Reading the clock through a guard that never goes backwards.
   *
   * Date.now() is not monotonic. An NTP correction during a long run produces
   * a service time of minus four milliseconds, which then flows into a mean
   * and a percentile and quietly lowers both. The alternative to clamping
   * would be throwing, but most clock reads happen inside a timer callback
   * where there is no caller frame to catch anything, so a throw there takes
   * the process down at the least useful possible moment. The clamp is
   * counted instead, and the count is on `stats()` where a report can see it.
   */
  #now(): number {
    const raw = this.#clock.now();
    if (!Number.isFinite(raw) || raw < this.#lastNow) {
      this.#clockRegressions++;
      return this.#lastNow;
    }
    this.#lastNow = raw;
    return raw;
  }

  get nominalConcurrency(): number {
    return this.#concurrency;
  }

  /** Slots that can still be used. Nominal concurrency minus abandoned holds. */
  get effectiveConcurrency(): number {
    return this.#concurrency - this.#held.size;
  }

  #availableSlots(): number {
    return this.#concurrency - this.#running.size - this.#held.size;
  }

  submit<T>(caseId: string, task: CaseTask<T>): Promise<CaseOutcome<T>> {
    if (typeof caseId !== 'string' || caseId.length === 0) {
      throw new DeadlinePoolError(
        'invalid-case-id',
        `A case id must be a non empty string and it was ${describe(caseId)}. ` +
          'Records are keyed by this id and joined back to the report by it, so an empty or ' +
          'non string id makes the resulting numbers impossible to attribute to anything.',
      );
    }
    if (typeof task !== 'function') {
      throw new DeadlinePoolError(
        'invalid-options',
        `The task for case ${JSON.stringify(caseId)} must be a function and it was ${describe(task)}. ` +
          'The pool calls it with a context carrying the deadline and the cancellation signal, so ' +
          'an already started promise cannot be used here: its clock started before the slot existed.',
      );
    }
    if (this.#closed) {
      throw new DeadlinePoolError(
        'pool-closed',
        `Case ${JSON.stringify(caseId)} was submitted after close() was called. ` +
          'A closed pool is draining, and admitting work into a draining pool produces a case ' +
          'whose queue wait includes the shutdown itself. Submit before closing, or build a new pool.',
      );
    }
    if (this.#entries.has(caseId)) {
      throw new DeadlinePoolError(
        'duplicate-case-id',
        `Case id ${JSON.stringify(caseId)} was submitted twice to the same pool. ` +
          'Two records under one id cannot be told apart in the summary, so the timeout rate and ' +
          'every percentile would silently count one of them twice. Give each case a distinct id.',
      );
    }
    if (this.effectiveConcurrency < this.#minEffectiveConcurrency) {
      const holders = [...this.#held.keys()];
      throw new DeadlinePoolError(
        'capacity-exhausted',
        `Case ${JSON.stringify(caseId)} was refused because only ${this.effectiveConcurrency} of ` +
          `${this.#concurrency} slots are still usable, which is below the minEffectiveConcurrency ` +
          `of ${this.#minEffectiveConcurrency}. The missing slots are held by abandoned cases that ` +
          `timed out but never stopped: ${holders.join(', ')}. Queueing more work now would produce ` +
          'timeouts caused by this pool rather than by the system under test. Call forceRelease on ' +
          'those cases once you know they are truly gone, or wait for them to settle.',
      );
    }
    if (this.#maxQueueDepth !== null && this.#queue.length >= this.#maxQueueDepth) {
      throw new DeadlinePoolError(
        'queue-full',
        `Case ${JSON.stringify(caseId)} was refused because ${this.#queue.length} cases are already ` +
          `waiting and maxQueueDepth is ${this.#maxQueueDepth}. Accepting it would add queue wait to ` +
          'a case that has no chance of being served in time, which shows up in the report as a ' +
          'timeout rather than as the backlog it actually is.',
      );
    }

    const admittedAt = this.#now();
    let resolveOutcome!: (outcome: CaseOutcome<T>) => void;
    const promise = new Promise<CaseOutcome<T>>((resolve) => {
      resolveOutcome = resolve;
    });

    const entry: Entry<unknown> = {
      caseId,
      task: task as CaseTask<unknown>,
      admittedAt,
      signal: new SignalSource(),
      resolve: resolveOutcome as (outcome: CaseOutcome<unknown>) => void,
      grantedAt: null,
      settledAt: null,
      releasedAt: null,
      releasedBy: null,
      status: null,
      charge: 'none',
      serviceBudgetMs: null,
      timeoutCharge: 'service',
      abandoned: false,
      cancelQueueTimer: null,
      cancelDeadlineTimer: null,
    };

    this.#entries.set(caseId, entry);
    this.#order.push(caseId);
    this.#queue.push(entry);
    this.#armQueueTimer(entry);
    this.#pump();
    return promise;
  }

  /**
   * A queued case can leave the queue for two different reasons, and the pool
   * arms one timer at whichever comes first rather than two that could both
   * fire. Reporting the wrong one is not cosmetic: `expired-in-queue` says the
   * pool never had capacity for the case, while `starved` says capacity
   * arrived too late for the case to be worth starting.
   */
  #armQueueTimer(entry: Entry<unknown>): void {
    let at: number | null = null;
    let cause: 'queue' | 'total' = 'queue';

    if (this.#queueDeadlineMs !== null) {
      at = entry.admittedAt + this.#queueDeadlineMs;
      cause = 'queue';
    }
    if (this.#totalDeadlineMs !== null) {
      const latestUsefulGrant = entry.admittedAt + this.#totalDeadlineMs - this.#minServiceMs;
      if (at === null || latestUsefulGrant < at) {
        at = latestUsefulGrant;
        cause = 'total';
      }
    }
    if (at === null) return;

    const delay = at - this.#now();
    entry.cancelQueueTimer = this.#clock.setTimer(delay, () => {
      if (entry.grantedAt !== null || entry.settledAt !== null) return;
      const index = this.#queue.indexOf(entry);
      if (index >= 0) this.#queue.splice(index, 1);
      if (cause === 'queue') {
        this.#settleUngranted(entry, 'expired-in-queue', 'queue');
      } else {
        this.#settleUngranted(entry, 'starved', 'total');
      }
    });
  }

  #pump(): void {
    // Granting a slot can settle a case synchronously (a task that throws
    // before its first await), which calls back into this method. Reentering
    // the loop from inside itself would grant against a slot count that the
    // outer frame is about to reuse, so the reentrant call just asks the
    // outer loop to go around again.
    if (this.#pumping) {
      this.#pumpAgain = true;
      return;
    }
    this.#pumping = true;
    try {
      do {
        this.#pumpAgain = false;
        while (this.#queue.length > 0 && this.#availableSlots() > 0) {
          const entry = this.#queue.shift();
          if (entry === undefined) break;
          this.#grant(entry);
        }
      } while (this.#pumpAgain);
    } finally {
      this.#pumping = false;
    }
    this.#checkDrain();
  }

  #grant(entry: Entry<unknown>): void {
    entry.cancelQueueTimer?.();
    entry.cancelQueueTimer = null;

    const now = this.#now();

    // The budget is the service deadline, shortened only by an explicit total
    // deadline. Queue wait is never subtracted otherwise, which is the entire
    // difference between this pool and a harness that starts the timer at
    // enqueue and then reports a case that got seven seconds of a thirty
    // second budget as a thirty second timeout.
    let budgetMs = this.#serviceDeadlineMs;
    let timeoutCharge: 'service' | 'total' = 'service';
    if (this.#totalDeadlineMs !== null) {
      const remaining = entry.admittedAt + this.#totalDeadlineMs - now;
      if (remaining < budgetMs) {
        budgetMs = remaining;
        timeoutCharge = 'total';
      }
    }

    // The queue timer normally catches this first, but a grant can land in the
    // same millisecond as the floor, and a caller with no total deadline at all
    // still reaches this line with a full budget. Checking here means a case is
    // never started with a budget the pool already knows is useless.
    if (budgetMs < this.#minServiceMs) {
      this.#settleUngranted(entry, 'starved', 'total');
      return;
    }

    entry.grantedAt = now;
    entry.serviceBudgetMs = budgetMs;
    entry.timeoutCharge = timeoutCharge;
    this.#running.set(entry.caseId, entry);

    const context: CaseContext = {
      caseId: entry.caseId,
      admittedAt: entry.admittedAt,
      grantedAt: now,
      deadlineAt: now + budgetMs,
      budgetMs,
      queueWaitMs: now - entry.admittedAt,
      signal: entry.signal,
    };

    entry.cancelDeadlineTimer = this.#clock.setTimer(budgetMs, () => {
      this.#onDeadline(entry);
    });

    let result: unknown;
    try {
      result = entry.task(context);
    } catch (error) {
      this.#finishTask(entry, 'failed', error, undefined);
      return;
    }
    Promise.resolve(result).then(
      (value) => {
        this.#finishTask(entry, 'completed', undefined, value);
      },
      (error: unknown) => {
        this.#finishTask(entry, 'failed', error, undefined);
      },
    );
  }

  /**
   * The deadline fired while the work was still running.
   *
   * The caller gets its answer now, on time. The pool does not pretend the
   * slot came back, because nothing about firing a timer stops a request that
   * is already in flight. The slot moves from `running` to `held` and stays
   * there until the task settles or the caller declares it gone.
   */
  #onDeadline(entry: Entry<unknown>): void {
    if (entry.settledAt !== null) return;
    const now = this.#now();

    entry.settledAt = now;
    entry.status = 'timed-out';
    entry.charge = entry.timeoutCharge;
    entry.abandoned = true;
    this.#running.delete(entry.caseId);
    this.#held.set(entry.caseId, entry);

    entry.signal.abort(
      `Case ${entry.caseId} exceeded its ${entry.timeoutCharge} budget of ` +
        `${String(entry.serviceBudgetMs)} ms and was abandoned. The slot it holds is not reusable ` +
        'until this task actually stops.',
    );

    const record = this.#snapshot(entry);
    entry.resolve({ status: 'timed-out', caseId: entry.caseId, charge: entry.timeoutCharge, record });

    this.#onAbandon?.({
      caseId: entry.caseId,
      at: now,
      charge: entry.timeoutCharge,
      heldSlots: this.#held.size,
      effectiveConcurrency: this.effectiveConcurrency,
    });
    this.#emitCapacity(now);

    // No pump here on purpose. Abandoning a case frees nothing.
    this.#checkDrain();
  }

  /** The task promise settled. Either it beat the deadline, or it is a late release. */
  #finishTask(
    entry: Entry<unknown>,
    status: 'completed' | 'failed',
    error: unknown,
    value: unknown,
  ): void {
    entry.cancelDeadlineTimer?.();
    entry.cancelDeadlineTimer = null;
    const now = this.#now();

    if (entry.settledAt !== null) {
      // The outcome was already reported as a timeout. What just happened is
      // the abandoned work finally stopping, which is the only honest moment
      // to hand the slot back.
      this.#release(entry, 'task', now);
      return;
    }

    entry.settledAt = now;
    entry.status = status;
    entry.charge = 'none';
    entry.releasedAt = now;
    entry.releasedBy = 'task';
    this.#running.delete(entry.caseId);

    const record = this.#snapshot(entry);
    if (status === 'completed') {
      entry.resolve({ status: 'completed', caseId: entry.caseId, value, record });
    } else {
      entry.resolve({ status: 'failed', caseId: entry.caseId, error, record });
    }
    this.#pump();
  }

  /** A case that left before it ever held a slot. */
  #settleUngranted(entry: Entry<unknown>, status: 'expired-in-queue' | 'starved', charge: DeadlineCharge): void {
    entry.cancelQueueTimer?.();
    entry.cancelQueueTimer = null;
    const now = this.#now();

    entry.settledAt = now;
    entry.status = status;
    entry.charge = charge;
    entry.releasedAt = now;
    entry.releasedBy = 'task';

    entry.signal.abort(
      status === 'expired-in-queue'
        ? `Case ${entry.caseId} waited longer than the queue deadline and was dropped without ever ` +
            'being granted a slot, so no work was started for it.'
        : `Case ${entry.caseId} reached the front of the queue with less than the minimum service ` +
            'budget left under the total deadline, so it was reported as starved rather than started ' +
            'and killed moments later.',
    );

    const record = this.#snapshot(entry);
    if (status === 'expired-in-queue') {
      entry.resolve({ status: 'expired-in-queue', caseId: entry.caseId, record });
    } else {
      entry.resolve({ status: 'starved', caseId: entry.caseId, record });
    }
    this.#checkDrain();
  }

  #release(entry: Entry<unknown>, by: ReleaseCause, now: number): void {
    if (entry.releasedAt !== null) return;
    entry.releasedAt = now;
    entry.releasedBy = by;
    this.#held.delete(entry.caseId);
    this.#emitCapacity(now);
    this.#pump();
  }

  /**
   * Declare that an abandoned case is never coming back and reclaim its slot.
   *
   * This is deliberately explicit and deliberately recorded. A pool that
   * reclaimed slots on a guess would be the same pool as the naive one; a pool
   * that never reclaimed them would deadlock behind a provider that hangs. The
   * record keeps `releasedBy: 'force'` so the summary can separate drag that
   * was measured from drag that was assumed to have ended.
   */
  forceRelease(caseId: string, _reason?: string): CaseRecord {
    const entry = this.#entries.get(caseId);
    if (entry === undefined) {
      throw new DeadlinePoolError(
        'unknown-case',
        `forceRelease was called for case ${JSON.stringify(caseId)}, which this pool has never seen. ` +
          'Only a case that was submitted here can hold one of its slots. Check the id against ' +
          'records(), which lists every case in admission order.',
      );
    }
    if (!this.#held.has(caseId)) {
      const state =
        entry.releasedAt !== null
          ? 'it has already released its slot'
          : entry.grantedAt !== null
            ? 'it is still running inside its deadline and has not been abandoned'
            : 'it is still waiting in the queue and holds no slot';
      throw new DeadlinePoolError(
        'not-abandoned',
        `forceRelease was called for case ${JSON.stringify(caseId)} but ${state}. ` +
          'Only an abandoned case holds a slot the pool cannot reclaim on its own. Forcing anything ' +
          'else would let the pool run more cases at once than its concurrency allows, which is the ' +
          'exact accounting error this module exists to prevent.',
      );
    }
    this.#release(entry, 'force', this.#now());
    return this.#snapshot(entry);
  }

  #emitCapacity(at: number): void {
    this.#onCapacityChange?.({
      at,
      heldSlots: this.#held.size,
      effectiveConcurrency: this.effectiveConcurrency,
      nominalConcurrency: this.#concurrency,
    });
  }

  #snapshot(entry: Entry<unknown>): CaseRecord {
    const settledAt = entry.settledAt;
    if (settledAt === null) {
      throw new DeadlinePoolError(
        'invalid-records',
        `A record was requested for case ${JSON.stringify(entry.caseId)} before it settled. ` +
          'A record describes a finished case, so building one early would report a duration that ' +
          'is still growing. Await the submit promise, or call drain() first.',
      );
    }
    const grantedAt = entry.grantedAt;
    const releasedAt = entry.releasedAt;
    return Object.freeze({
      caseId: entry.caseId,
      status: entry.status ?? 'failed',
      charge: entry.charge,
      admittedAt: entry.admittedAt,
      grantedAt,
      settledAt,
      releasedAt,
      releasedBy: entry.releasedBy,
      queueWaitMs: (grantedAt ?? settledAt) - entry.admittedAt,
      serviceMs: grantedAt === null ? 0 : settledAt - grantedAt,
      totalMs: settledAt - entry.admittedAt,
      serviceBudgetMs: entry.serviceBudgetMs,
      abandoned: entry.abandoned,
      slotHeldMs: grantedAt === null || releasedAt === null ? null : releasedAt - grantedAt,
      dragMs: entry.abandoned ? (releasedAt === null ? null : releasedAt - settledAt) : 0,
    });
  }

  /** Frozen records for every settled case, in admission order. */
  records(): CaseRecord[] {
    const out: CaseRecord[] = [];
    for (const caseId of this.#order) {
      const entry = this.#entries.get(caseId);
      if (entry === undefined || entry.settledAt === null) continue;
      out.push(this.#snapshot(entry));
    }
    return out;
  }

  record(caseId: string): CaseRecord {
    const entry = this.#entries.get(caseId);
    if (entry === undefined) {
      throw new DeadlinePoolError(
        'unknown-case',
        `No case with id ${JSON.stringify(caseId)} was ever submitted to this pool. ` +
          'Ids are compared exactly, so a trimmed or re-cased id will not match. ' +
          'records() lists every case this pool has seen.',
      );
    }
    return this.#snapshot(entry);
  }

  stats(): PoolStats {
    let settled = 0;
    let released = 0;
    for (const entry of this.#entries.values()) {
      if (entry.settledAt !== null) settled++;
      if (entry.releasedAt !== null) released++;
    }
    return {
      nominalConcurrency: this.#concurrency,
      effectiveConcurrency: this.effectiveConcurrency,
      running: this.#running.size,
      queued: this.#queue.length,
      heldByAbandoned: this.#held.size,
      admitted: this.#entries.size,
      settled,
      released,
      clockRegressions: this.#clockRegressions,
      closed: this.#closed,
    };
  }

  close(): void {
    this.#closed = true;
  }

  #idle(): boolean {
    return this.#queue.length === 0 && this.#running.size === 0 && this.#held.size === 0;
  }

  #checkDrain(): void {
    if (!this.#idle()) return;
    const waiters = this.#drainWaiters.splice(0, this.#drainWaiters.length);
    for (const waiter of waiters) waiter();
  }

  /**
   * Resolve once nothing is queued, running, or held.
   *
   * "Held" is the part that matters. Waiting only for the outcome promises
   * returns while abandoned work is still burning capacity, and a summary
   * built at that instant reports a drag of zero because none of the abandoned
   * cases have a release timestamp yet. If a provider hangs forever, drain
   * waits forever on purpose: use forceRelease to make the decision explicit.
   */
  drain(): Promise<CaseRecord[]> {
    if (this.#idle()) return Promise.resolve(this.records());
    return new Promise<CaseRecord[]>((resolve) => {
      this.#drainWaiters.push(() => {
        resolve(this.records());
      });
    });
  }
}

export function createDeadlinePool(options: DeadlinePoolOptions): DeadlinePool {
  return new DeadlinePool(options);
}
