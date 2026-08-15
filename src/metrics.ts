/**
 * Turning records into a report, without letting the report answer a question
 * it was never given enough information to answer.
 *
 * Three refusals live in here, and each one corresponds to a plausible looking
 * number that a harness would otherwise print:
 *
 *   1. A percentile with no stated clock. "p95 latency" over a bounded pool is
 *      ambiguous, and the ambiguity is worth a factor of four. Every
 *      distribution in the summary is named for what it measures.
 *   2. A summary built while abandoned work is still holding slots. The drag
 *      figure would come back as zero, because none of the abandoned cases has
 *      a release timestamp yet, and zero is the single most misleading value
 *      that field can take.
 *   3. A set of records describing more simultaneous slot holders than the
 *      pool had slots. That is arithmetically impossible for a correct run and
 *      it is exactly what a harness that releases the slot at the timeout race
 *      produces, so it is refused rather than averaged.
 */

import { DeadlinePoolError, describe, requirePositiveInteger } from './errors.js';
import type { CaseRecord, CaseStatus, DeadlineCharge } from './pool.js';

export interface Distribution {
  readonly count: number;
  readonly sum: number;
  readonly min: number;
  readonly max: number;
  readonly mean: number;
  readonly p50: number;
  readonly p90: number;
  readonly p95: number;
  readonly p99: number;
}

export interface DragSummary {
  /** Cases whose outcome was reported while the work was still running. */
  readonly abandonedCases: number;
  readonly releasedByTask: number;
  readonly releasedByForce: number;
  readonly stillHeld: number;
  /** Slot milliseconds consumed after the pool had already reported the outcome. */
  readonly totalDragMs: number;
  readonly meanDragMs: number;
  readonly maxDragMs: number;
}

export interface CapacitySummary {
  readonly nominal: number;
  /** Time weighted average of usable slots across the run. */
  readonly meanEffective: number;
  readonly minEffective: number;
  /** Peak simultaneous slot holders observed in the records. */
  readonly peakOccupancy: number;
  readonly slotMsLostToDrag: number;
}

export interface RunSummary {
  readonly cases: number;
  readonly window: { readonly from: number; readonly to: number; readonly durationMs: number };
  readonly byStatus: Readonly<Record<CaseStatus, number>>;
  readonly chargedTo: Readonly<Record<DeadlineCharge, number>>;
  readonly timeoutRate: number;
  /** Wait for a slot. Reported separately because it is not the model's time. */
  readonly queueWait: Distribution;
  /** Time on a worker. Null when no case in the set was ever granted a slot. */
  readonly service: Distribution | null;
  readonly total: Distribution;
  /** Share of all elapsed case time that was spent waiting rather than working. */
  readonly waitShare: number;
  readonly drag: DragSummary;
  readonly capacity: CapacitySummary;
  readonly unreleasedCases: number;
}

export interface SummaryOptions {
  /** The pool's nominal slot count. Required, because drag is meaningless without it. */
  concurrency: number;
  /**
   * Allow records whose slot has not come back yet. Off by default: the drag
   * numbers in such a summary understate reality by an unknown amount.
   */
  allowUnreleased?: boolean;
}

export interface CapacitySegment {
  readonly from: number;
  readonly to: number;
  readonly heldByAbandoned: number;
  readonly effectiveConcurrency: number;
}

export type TimeoutCause = 'capacity-drag' | 'queue-pressure' | 'service-latency' | 'mixed';

export interface TimeoutAttribution {
  readonly caseId: string;
  readonly status: CaseStatus;
  readonly charge: DeadlineCharge;
  readonly queueWaitMs: number;
  readonly serviceMs: number;
  /** How much of this case's wait overlapped slots held by abandoned work. */
  readonly dragOverlapMs: number;
  readonly cause: TimeoutCause;
}

/**
 * Nearest rank percentile on the sorted sample.
 *
 * No interpolation, deliberately. Interpolating invents a latency that no case
 * actually experienced, which is harmless for a smooth distribution and
 * actively misleading for the bimodal one a bounded pool produces, where the
 * cases cluster around "served promptly" and "waited behind a stall" with very
 * little in between.
 */
export function percentile(values: readonly number[], p: number): number {
  if (!Array.isArray(values) || values.length === 0) {
    throw new DeadlinePoolError(
      'invalid-records',
      `percentile was given ${describe(values)} instead of a non empty array of numbers. ` +
        'There is no defensible percentile of an empty sample: returning zero would read as a fast ' +
        'run and returning NaN would poison every aggregate downstream. Check the sample size first.',
    );
  }
  if (typeof p !== 'number' || !Number.isFinite(p) || p <= 0 || p > 100) {
    throw new DeadlinePoolError(
      'invalid-percentile',
      `The percentile must be a number greater than zero and at most 100, and it was ${describe(p)}. ` +
        'Note that this function takes 95 rather than 0.95, because a value of 0.95 is a legal ' +
        'percentile that would silently return very close to the minimum.',
    );
  }
  const sorted = [...values].sort((a, b) => a - b);
  for (const value of sorted) {
    if (!Number.isFinite(value)) {
      throw new DeadlinePoolError(
        'invalid-records',
        `The sample passed to percentile contains ${describe(value)}. A single non finite duration ` +
          'sorts to one end of the sample and takes the tail percentiles with it, so the value is ' +
          'refused here rather than published. Find the case that produced it.',
      );
    }
  }
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  const result = sorted[index];
  // The index is clamped into range above, so this is unreachable; it exists
  // because noUncheckedIndexedAccess is on and a cast would hide a real bug if
  // the clamping above were ever changed.
  if (result === undefined) {
    throw new DeadlinePoolError('invalid-records', 'The percentile index fell outside the sample.');
  }
  return result;
}

export function distribution(values: readonly number[]): Distribution {
  if (!Array.isArray(values) || values.length === 0) {
    throw new DeadlinePoolError(
      'invalid-records',
      `distribution was given ${describe(values)} instead of a non empty array of numbers. ` +
        'An empty distribution has no minimum, maximum or mean, and inventing zeros for them ' +
        'would make a run with no data look like a run that was instant.',
    );
  }
  let sum = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new DeadlinePoolError(
        'invalid-records',
        `distribution was given ${describe(value)} as one of its samples. Durations here are ` +
          'differences between two clock readings, so a non finite one means the clock misbehaved ' +
          'or a record was built before its case settled.',
      );
    }
    sum += value;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return {
    count: values.length,
    sum,
    min,
    max,
    mean: sum / values.length,
    p50: percentile(values, 50),
    p90: percentile(values, 90),
    p95: percentile(values, 95),
    p99: percentile(values, 99),
  };
}

interface Interval {
  readonly from: number;
  readonly to: number;
}

function dragIntervals(records: readonly CaseRecord[]): Interval[] {
  const out: Interval[] = [];
  for (const record of records) {
    if (!record.abandoned || record.releasedAt === null) continue;
    if (record.releasedAt <= record.settledAt) continue;
    out.push({ from: record.settledAt, to: record.releasedAt });
  }
  return out;
}

function overlapMs(window: Interval, intervals: readonly Interval[]): number {
  if (window.to <= window.from) return 0;
  const clipped: Interval[] = [];
  for (const interval of intervals) {
    const from = Math.max(window.from, interval.from);
    const to = Math.min(window.to, interval.to);
    if (to > from) clipped.push({ from, to });
  }
  if (clipped.length === 0) return 0;
  // Union rather than sum: two abandoned cases holding slots over the same
  // second cost that case one second of waiting, not two.
  clipped.sort((a, b) => a.from - b.from);
  let total = 0;
  let cursorFrom = clipped[0]?.from ?? 0;
  let cursorTo = clipped[0]?.to ?? 0;
  for (let i = 1; i < clipped.length; i++) {
    const next = clipped[i];
    if (next === undefined) continue;
    if (next.from > cursorTo) {
      total += cursorTo - cursorFrom;
      cursorFrom = next.from;
      cursorTo = next.to;
    } else if (next.to > cursorTo) {
      cursorTo = next.to;
    }
  }
  total += cursorTo - cursorFrom;
  return total;
}

/**
 * Usable capacity over time, derived from the records alone.
 *
 * A slot is counted as lost from the instant the pool reported a timeout to
 * the instant the work behind it actually stopped. Before the timeout the slot
 * was doing its job, and after the release it is available again. The interval
 * between is capacity the run was billed for and did not have.
 */
export function capacityTimeline(records: readonly CaseRecord[], concurrency: number): CapacitySegment[] {
  const slots = requirePositiveInteger(
    'concurrency',
    concurrency,
    'A capacity timeline is the nominal slot count minus the slots held by abandoned work, so ' +
      'the nominal count has to be supplied. It is not recoverable from the records themselves.',
  );
  validateRecordSet(records);

  const intervals = dragIntervals(records);
  const boundaries = new Set<number>();
  let from = Number.POSITIVE_INFINITY;
  let to = Number.NEGATIVE_INFINITY;
  for (const record of records) {
    from = Math.min(from, record.admittedAt);
    to = Math.max(to, record.releasedAt ?? record.settledAt);
  }
  boundaries.add(from);
  boundaries.add(to);
  for (const interval of intervals) {
    if (interval.from >= from && interval.from <= to) boundaries.add(interval.from);
    if (interval.to >= from && interval.to <= to) boundaries.add(interval.to);
  }

  const points = [...boundaries].sort((a, b) => a - b);
  const segments: CapacitySegment[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const segFrom = points[i];
    const segTo = points[i + 1];
    if (segFrom === undefined || segTo === undefined || segTo <= segFrom) continue;
    let held = 0;
    for (const interval of intervals) {
      if (interval.from <= segFrom && interval.to >= segTo) held++;
    }
    const previous = segments[segments.length - 1];
    if (previous !== undefined && previous.heldByAbandoned === held && previous.to === segFrom) {
      segments[segments.length - 1] = {
        from: previous.from,
        to: segTo,
        heldByAbandoned: held,
        effectiveConcurrency: previous.effectiveConcurrency,
      };
      continue;
    }
    segments.push({
      from: segFrom,
      to: segTo,
      heldByAbandoned: held,
      effectiveConcurrency: Math.max(0, slots - held),
    });
  }
  return segments;
}

/**
 * Why each unfinished case failed to finish.
 *
 * The naive answer is always "the provider was slow", because the only number
 * on the record is a duration and the duration is large. Splitting the wait
 * from the service and then asking how much of that wait sat behind abandoned
 * work is what separates a provider problem from a harness that ate its own
 * capacity.
 */
export function attributeTimeouts(records: readonly CaseRecord[]): TimeoutAttribution[] {
  validateRecordSet(records);
  const out: TimeoutAttribution[] = [];
  for (const record of records) {
    if (record.status === 'completed' || record.status === 'failed') continue;
    const others = records.filter((other) => other.caseId !== record.caseId);
    const waitWindow: Interval = {
      from: record.admittedAt,
      to: record.grantedAt ?? record.settledAt,
    };
    const dragOverlap = overlapMs(waitWindow, dragIntervals(others));
    out.push({
      caseId: record.caseId,
      status: record.status,
      charge: record.charge,
      queueWaitMs: record.queueWaitMs,
      serviceMs: record.serviceMs,
      dragOverlapMs: dragOverlap,
      cause: classify(record.queueWaitMs, record.serviceMs, dragOverlap),
    });
  }
  return out;
}

function classify(queueWaitMs: number, serviceMs: number, dragOverlapMs: number): TimeoutCause {
  // The thresholds are stated here rather than tuned, so a reader can disagree
  // with them explicitly instead of discovering them by experiment.
  if (queueWaitMs === 0) return 'service-latency';
  if (dragOverlapMs > 0 && dragOverlapMs * 2 >= queueWaitMs) return 'capacity-drag';
  if (queueWaitMs > serviceMs) return 'queue-pressure';
  if (dragOverlapMs > 0) return 'mixed';
  return 'service-latency';
}

function validateRecordSet(records: readonly CaseRecord[]): void {
  if (!Array.isArray(records) || records.length === 0) {
    throw new DeadlinePoolError(
      'invalid-records',
      `Expected a non empty array of case records and received ${describe(records)}. ` +
        'A run with no records is not a run with a zero timeout rate, it is a run that produced ' +
        'no evidence, and the two should not print the same summary.',
    );
  }
  const seen = new Set<string>();
  for (const record of records) {
    if (typeof record !== 'object' || record === null || typeof record.caseId !== 'string') {
      throw new DeadlinePoolError(
        'invalid-records',
        `One of the entries is ${describe(record)} rather than a case record. Records come from ` +
          'DeadlinePool.records() or from the outcome objects, and hand built objects will be ' +
          'missing the release timestamps that every capacity figure depends on.',
      );
    }
    if (seen.has(record.caseId)) {
      throw new DeadlinePoolError(
        'invalid-records',
        `Case id ${JSON.stringify(record.caseId)} appears more than once in the record set. ` +
          'Duplicates double count in the timeout rate and in every percentile, and because both ' +
          'copies are internally consistent the resulting report looks entirely plausible.',
      );
    }
    seen.add(record.caseId);
    if (record.queueWaitMs < 0 || record.serviceMs < 0 || record.totalMs < 0) {
      throw new DeadlinePoolError(
        'invalid-records',
        `Case ${JSON.stringify(record.caseId)} has a negative duration ` +
          `(queue wait ${record.queueWaitMs}, service ${record.serviceMs}, total ${record.totalMs}). ` +
          'That means the clock moved backwards during the run, which quietly lowers every mean it ' +
          'touches. Use a monotonic clock source and rerun rather than publishing this.',
      );
    }
  }
}

/**
 * Refuse a record set that describes more simultaneous slot holders than the
 * pool had slots.
 *
 * This is the fingerprint of releasing a slot at the timeout instead of at the
 * moment the work stopped. Such a harness reports eight cases running in an
 * eight slot pool while three more are still burning workers, and every
 * individual number it prints is consistent with every other one.
 */
function checkOccupancy(records: readonly CaseRecord[], concurrency: number): number {
  const events: { at: number; delta: number }[] = [];
  for (const record of records) {
    if (record.grantedAt === null || record.releasedAt === null) continue;
    // A zero length occupancy contributes nothing and would otherwise make the
    // sweep dip below zero, hiding a genuine overlap somewhere else.
    if (record.releasedAt <= record.grantedAt) continue;
    events.push({ at: record.grantedAt, delta: 1 });
    events.push({ at: record.releasedAt, delta: -1 });
  }
  // Releases sort before grants at the same instant, because a slot freed at
  // time t is legitimately reused at time t.
  events.sort((a, b) => (a.at === b.at ? a.delta - b.delta : a.at - b.at));

  let current = 0;
  let peak = 0;
  for (const event of events) {
    current += event.delta;
    if (current > peak) peak = current;
  }
  if (peak > concurrency) {
    throw new DeadlinePoolError(
      'over-capacity',
      `The records describe ${peak} cases holding a slot at the same moment in a pool of ` +
        `${concurrency}. That cannot happen in a run where the slot is returned when the work ` +
        'stops, and it is what happens when the slot is returned when the deadline fires instead: ' +
        'the abandoned request keeps consuming a worker while the pool starts another case in its ' +
        'place. Either the concurrency passed here is not the concurrency the run used, or the ' +
        'records came from a harness that released slots it did not own.',
    );
  }
  return peak;
}

export function summarize(records: readonly CaseRecord[], options: SummaryOptions): RunSummary {
  if (typeof options !== 'object' || options === null) {
    throw new DeadlinePoolError(
      'invalid-options',
      `summarize needs an options object carrying at least the pool concurrency, and it received ` +
        `${describe(options)}. Concurrency is required because the capacity figures are stated ` +
        'relative to it and cannot be recovered from the records on their own.',
    );
  }
  const slots = requirePositiveInteger(
    'concurrency',
    options.concurrency,
    'It is the nominal slot count of the pool that produced these records.',
  );
  validateRecordSet(records);

  const unreleased = records.filter((record) => record.releasedAt === null);
  if (unreleased.length > 0 && options.allowUnreleased !== true) {
    const ids = unreleased.map((record) => record.caseId).slice(0, 5).join(', ');
    throw new DeadlinePoolError(
      'unreleased-records',
      `${unreleased.length} of ${records.length} cases have not released their slot yet ` +
        `(${ids}${unreleased.length > 5 ? ', and more' : ''}). Summarising now would report their ` +
        'drag as zero, because drag is measured from the reported outcome to the actual release and ' +
        'the release has not happened. Await pool.drain(), call forceRelease for work you know is ' +
        'gone, or pass allowUnreleased: true if you accept an understated capacity figure.',
    );
  }

  const peak = checkOccupancy(records, slots);

  const byStatus: Record<CaseStatus, number> = {
    completed: 0,
    failed: 0,
    'timed-out': 0,
    'expired-in-queue': 0,
    starved: 0,
  };
  const chargedTo: Record<DeadlineCharge, number> = { service: 0, total: 0, queue: 0, none: 0 };

  const queueWaits: number[] = [];
  const services: number[] = [];
  const totals: number[] = [];
  const drags: number[] = [];

  let from = Number.POSITIVE_INFINITY;
  let to = Number.NEGATIVE_INFINITY;
  let abandonedCases = 0;
  let releasedByTask = 0;
  let releasedByForce = 0;
  let stillHeld = 0;
  let totalDragMs = 0;

  for (const record of records) {
    byStatus[record.status] += 1;
    chargedTo[record.charge] += 1;
    queueWaits.push(record.queueWaitMs);
    totals.push(record.totalMs);
    if (record.grantedAt !== null) services.push(record.serviceMs);
    from = Math.min(from, record.admittedAt);
    to = Math.max(to, record.releasedAt ?? record.settledAt);
    if (record.abandoned) {
      abandonedCases++;
      if (record.releasedAt === null) {
        stillHeld++;
      } else {
        if (record.releasedBy === 'force') releasedByForce++;
        else releasedByTask++;
        const drag = record.dragMs ?? 0;
        drags.push(drag);
        totalDragMs += drag;
      }
    }
  }

  const timeouts = byStatus['timed-out'] + byStatus['expired-in-queue'] + byStatus.starved;
  const totalElapsed = totals.reduce((acc, value) => acc + value, 0);
  const totalWait = queueWaits.reduce((acc, value) => acc + value, 0);

  const segments = capacityTimeline(records, slots);
  let weighted = 0;
  let span = 0;
  let minEffective = slots;
  for (const segment of segments) {
    const width = segment.to - segment.from;
    weighted += segment.effectiveConcurrency * width;
    span += width;
    if (segment.effectiveConcurrency < minEffective) minEffective = segment.effectiveConcurrency;
  }

  return {
    cases: records.length,
    window: { from, to, durationMs: to - from },
    byStatus,
    chargedTo,
    timeoutRate: timeouts / records.length,
    queueWait: distribution(queueWaits),
    service: services.length > 0 ? distribution(services) : null,
    total: distribution(totals),
    // Zero elapsed time across every case is possible with a virtual clock that
    // never advanced. Reporting a wait share of zero there is correct: nothing
    // waited, because nothing took any time at all.
    waitShare: totalElapsed === 0 ? 0 : totalWait / totalElapsed,
    drag: {
      abandonedCases,
      releasedByTask,
      releasedByForce,
      stillHeld,
      totalDragMs,
      meanDragMs: drags.length === 0 ? 0 : totalDragMs / drags.length,
      maxDragMs: drags.length === 0 ? 0 : Math.max(...drags),
    },
    capacity: {
      nominal: slots,
      meanEffective: span === 0 ? slots : weighted / span,
      minEffective,
      peakOccupancy: peak,
      slotMsLostToDrag: totalDragMs,
    },
    unreleasedCases: unreleased.length,
  };
}
