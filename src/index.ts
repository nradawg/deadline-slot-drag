/**
 * deadline-slot-drag: per case deadlines over a bounded worker pool, where the
 * budget starts when a slot is granted and a slot is not considered returned
 * until the work that held it actually stops.
 *
 * The obvious harness gets three things wrong at once, and the three compound.
 *
 * ONE: the deadline timer starts when the case is enqueued. With eight workers,
 * two hundred cases averaging two seconds each, and one provider stall, a case
 * can sit twenty three seconds in the queue and receive seven seconds of its
 * thirty second budget. Its recorded duration is thirty thousand milliseconds
 * and seventy seven percent of that is waiting. Here the budget is armed at the
 * grant, queue wait is recorded on its own field, and no percentile mixes them.
 *
 * TWO: racing the work against a sleep settles the race but does not stop the
 * work. The naive pool releases the slot in the `finally` around that race, so
 * the provider request keeps consuming a worker that the pool has already given
 * to someone else. Here the outcome is delivered at the deadline, on time, and
 * the slot moves into a held set that is only cleared when the task settles or
 * the caller calls forceRelease. `stats().effectiveConcurrency` shows what is
 * actually left.
 *
 * THREE: the report then attributes the result to model latency. Effective
 * concurrency falls from eight to five after three abandonments, queue wait
 * grows, the timeout rate climbs from roughly one percent to nineteen, and
 * every number is internally consistent with every other number. The rerun on a
 * quiet machine comes back green because the stall does not recur. Here
 * `summarize` refuses a record set that describes more simultaneous slot
 * holders than the pool had slots, and `attributeTimeouts` reports how much of
 * each timed out case's wait sat behind abandoned work.
 *
 * ```ts
 * import { createDeadlinePool, summarize, attributeTimeouts } from 'deadline-slot-drag';
 *
 * const pool = createDeadlinePool({
 *   concurrency: 8,
 *   serviceDeadlineMs: 30_000,
 *   queueDeadlineMs: 60_000,
 * });
 *
 * const outcomes = await Promise.all(
 *   cases.map((c) => pool.submit(c.id, ({ signal, budgetMs }) => callModel(c, { signal, budgetMs }))),
 * );
 *
 * pool.close();
 * const records = await pool.drain();
 * const summary = summarize(records, { concurrency: 8 });
 *
 * console.log(summary.service.p95, summary.queueWait.p95, summary.drag.totalDragMs);
 * ```
 */

export { DeadlinePoolError } from './errors.js';
export type { DeadlinePoolErrorCode } from './errors.js';

export { systemClock, VirtualClock } from './clock.js';
export type { CancelTimer, Clock } from './clock.js';

export { createDeadlinePool, DeadlinePool, linkAbortController } from './pool.js';
export type {
  AbandonEvent,
  CapacityEvent,
  CaseContext,
  CaseOutcome,
  CaseRecord,
  CaseSignal,
  CaseStatus,
  CaseTask,
  DeadlineCharge,
  DeadlinePoolOptions,
  PoolStats,
  ReleaseCause,
} from './pool.js';

export { attributeTimeouts, capacityTimeline, distribution, percentile, summarize } from './metrics.js';
export type {
  CapacitySegment,
  CapacitySummary,
  Distribution,
  DragSummary,
  RunSummary,
  SummaryOptions,
  TimeoutAttribution,
  TimeoutCause,
} from './metrics.js';
