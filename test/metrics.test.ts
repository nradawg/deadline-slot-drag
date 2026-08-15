import { describe, expect, it } from 'vitest';
import {
  DeadlinePoolError,
  VirtualClock,
  attributeTimeouts,
  capacityTimeline,
  createDeadlinePool,
  distribution,
  percentile,
  summarize,
  type CaseRecord,
} from '../src/index.js';
import { makeRecord, runaway } from './helpers.js';

describe('percentile', () => {
  it('uses nearest rank so every reported value is one a case actually saw', () => {
    const values = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    expect(percentile(values, 50)).toBe(50);
    expect(percentile(values, 90)).toBe(90);
    expect(percentile(values, 95)).toBe(100);
    expect(percentile(values, 100)).toBe(100);
  });

  it('does not interpolate between the two modes of a bounded pool', () => {
    // Nine fast cases and one that waited behind a stall. An interpolating
    // p90 would invent a latency between the two clusters that nothing saw.
    const values = [5, 5, 5, 5, 5, 5, 5, 5, 5, 4000];
    expect(percentile(values, 90)).toBe(5);
    expect(percentile(values, 91)).toBe(4000);
  });

  it('sorts before ranking rather than trusting the input order', () => {
    expect(percentile([90, 10, 50, 30, 70], 50)).toBe(50);
  });

  it('handles a single sample', () => {
    expect(percentile([42], 99)).toBe(42);
  });

  it('refuses an empty sample instead of returning zero', () => {
    expect(() => percentile([], 95)).toThrow(/no defensible percentile of an empty sample/);
  });

  it('refuses a fraction, because 0.95 is a legal percentile very near the minimum', () => {
    expect(() => percentile([1, 2, 3], 0)).toThrow(DeadlinePoolError);
    expect(() => percentile([1, 2, 3], 0.95)).not.toThrow();
    expect(() => percentile([1, 2, 3], 101)).toThrow(/at most 100/);
  });

  it('refuses a sample containing a non finite duration', () => {
    expect(() => percentile([1, 2, Number.NaN], 50)).toThrow(/sorts to one end of the sample/);
  });
});

describe('distribution', () => {
  it('summarises a sample', () => {
    const dist = distribution([10, 20, 30, 40]);
    expect(dist.count).toBe(4);
    expect(dist.sum).toBe(100);
    expect(dist.min).toBe(10);
    expect(dist.max).toBe(40);
    expect(dist.mean).toBe(25);
    expect(dist.p50).toBe(20);
  });

  it('refuses an empty sample', () => {
    expect(() => distribution([])).toThrow(/no minimum, maximum or mean/);
  });

  it('refuses a non finite sample value', () => {
    expect(() => distribution([1, Number.POSITIVE_INFINITY])).toThrow(DeadlinePoolError);
  });
});

describe('record set validation', () => {
  it('refuses an empty record set rather than reporting a zero timeout rate', () => {
    expect(() => summarize([], { concurrency: 4 })).toThrow(/not a run with a zero timeout rate/);
  });

  it('refuses records that are not records', () => {
    expect(() => summarize([null as unknown as CaseRecord], { concurrency: 1 })).toThrow(
      /rather than a case record/,
    );
  });

  it('refuses duplicate case ids, because both copies look plausible', () => {
    const records = [makeRecord({ caseId: 'a' }), makeRecord({ caseId: 'a' })];
    expect(() => summarize(records, { concurrency: 2 })).toThrow(/appears more than once/);
  });

  it('refuses a negative duration produced by a clock that moved backwards', () => {
    const broken = { ...makeRecord({ caseId: 'a' }), serviceMs: -5 } as CaseRecord;
    expect(() => summarize([broken], { concurrency: 1 })).toThrow(/clock moved backwards/);
  });

  it('refuses a summary with no concurrency', () => {
    // @ts-expect-error concurrency is deliberately required
    expect(() => summarize([makeRecord()], {})).toThrow(/concurrency must be an integer/);
  });

  it('refuses a missing options object', () => {
    // @ts-expect-error options are deliberately required
    expect(() => summarize([makeRecord()])).toThrow(/needs an options object/);
  });
});

describe('summarize refuses to publish a drag of zero it has not measured', () => {
  it('refuses records whose slot is still held', () => {
    const records = [
      makeRecord({ caseId: 'done', admittedAt: 0, grantedAt: 0, settledAt: 10 }),
      makeRecord({
        caseId: 'stalled',
        status: 'timed-out',
        charge: 'service',
        admittedAt: 0,
        grantedAt: 0,
        settledAt: 30,
        releasedAt: null,
        abandoned: true,
      }),
    ];
    expect(() => summarize(records, { concurrency: 2 })).toThrow(/have not released their slot yet/);
    expect(() => summarize(records, { concurrency: 2 })).toThrow(/would report their drag as zero/);
  });

  it('allows it when the caller says so, and says how many were unreleased', () => {
    const records = [
      makeRecord({ caseId: 'done', admittedAt: 0, grantedAt: 0, settledAt: 10 }),
      makeRecord({
        caseId: 'stalled',
        status: 'timed-out',
        charge: 'service',
        admittedAt: 0,
        grantedAt: 0,
        settledAt: 30,
        releasedAt: null,
        abandoned: true,
      }),
    ];
    const summary = summarize(records, { concurrency: 2, allowUnreleased: true });
    expect(summary.unreleasedCases).toBe(1);
    expect(summary.drag.stillHeld).toBe(1);
    expect(summary.drag.totalDragMs).toBe(0);
  });
});

describe('summarize refuses a record set that overspent its slots', () => {
  it('rejects three simultaneous holders in a pool of two', () => {
    const records = [
      makeRecord({ caseId: 'a', admittedAt: 0, grantedAt: 0, settledAt: 100 }),
      makeRecord({ caseId: 'b', admittedAt: 0, grantedAt: 0, settledAt: 100 }),
      makeRecord({ caseId: 'c', admittedAt: 0, grantedAt: 10, settledAt: 100 }),
    ];
    expect(() => summarize(records, { concurrency: 2 })).toThrow(/3 cases holding a slot/);
    expect(() => summarize(records, { concurrency: 2 })).toThrow(
      /released slots it did not own/,
    );
  });

  it('is exactly what the naive harness produces, and the honest one does not', () => {
    // The naive harness stamps releasedAt at the deadline while the request is
    // still running, so a fresh case starts in a slot that is still occupied.
    const naive = [
      makeRecord({
        caseId: 'stalled',
        status: 'timed-out',
        admittedAt: 0,
        grantedAt: 0,
        settledAt: 30,
        releasedAt: 30,
        abandoned: false,
      }),
      makeRecord({ caseId: 'next', admittedAt: 0, grantedAt: 30, settledAt: 60, releasedAt: 60 }),
    ];
    // Two records, one slot, no overlap by the naive account: it passes.
    expect(() => summarize(naive, { concurrency: 1 })).not.toThrow();

    const honest = [
      makeRecord({
        caseId: 'stalled',
        status: 'timed-out',
        charge: 'service',
        admittedAt: 0,
        grantedAt: 0,
        settledAt: 30,
        releasedAt: 200,
        abandoned: true,
      }),
      // ...but if the harness also started the next case at 30, the honest
      // release timestamp exposes the overlap the naive one hid.
      makeRecord({ caseId: 'next', admittedAt: 0, grantedAt: 30, settledAt: 60, releasedAt: 60 }),
    ];
    expect(() => summarize(honest, { concurrency: 1 })).toThrow(/2 cases holding a slot/);
  });

  it('does not count a zero length occupancy as an overlap', () => {
    const records = [
      makeRecord({ caseId: 'instant', admittedAt: 0, grantedAt: 0, settledAt: 0, releasedAt: 0 }),
      makeRecord({ caseId: 'real', admittedAt: 0, grantedAt: 0, settledAt: 50, releasedAt: 50 }),
    ];
    const summary = summarize(records, { concurrency: 1 });
    expect(summary.capacity.peakOccupancy).toBe(1);
  });
});

describe('summarize separates the clocks', () => {
  const records = [
    // Served promptly, 20ms of work.
    makeRecord({ caseId: 'fast', admittedAt: 0, grantedAt: 0, settledAt: 20, releasedAt: 20 }),
    // Waited 80ms behind the queue, then worked for 20ms.
    makeRecord({ caseId: 'waited', admittedAt: 0, grantedAt: 80, settledAt: 100, releasedAt: 100 }),
    // Never got a slot at all.
    makeRecord({
      caseId: 'dropped',
      status: 'expired-in-queue',
      charge: 'queue',
      admittedAt: 0,
      grantedAt: null,
      settledAt: 60,
      releasedAt: 60,
    }),
  ];

  it('reports queue wait and service as separate distributions', () => {
    const summary = summarize(records, { concurrency: 2 });
    expect(summary.queueWait.count).toBe(3);
    expect(summary.queueWait.max).toBe(80);
    expect(summary.service?.count).toBe(2);
    expect(summary.service?.max).toBe(20);
    expect(summary.total.max).toBe(100);
  });

  it('excludes a case that never held a slot from the service distribution', () => {
    const summary = summarize(records, { concurrency: 2 });
    // Folding the dropped case in as a zero would drag the service mean down
    // and make a starved run look fast.
    expect(summary.service?.mean).toBe(20);
  });

  it('reports the share of elapsed time that was waiting rather than working', () => {
    const summary = summarize(records, { concurrency: 2 });
    // Waits are 0, 80 and 60 over totals of 20, 100 and 60.
    expect(summary.waitShare).toBeCloseTo(140 / 180, 10);
  });

  it('returns a null service distribution when nothing was ever granted', () => {
    const summary = summarize(
      [
        makeRecord({
          caseId: 'dropped',
          status: 'expired-in-queue',
          charge: 'queue',
          grantedAt: null,
          settledAt: 60,
          releasedAt: 60,
        }),
      ],
      { concurrency: 1 },
    );
    expect(summary.service).toBe(null);
  });

  it('counts statuses and the budget each timeout was charged to', () => {
    const summary = summarize(records, { concurrency: 2 });
    expect(summary.byStatus.completed).toBe(2);
    expect(summary.byStatus['expired-in-queue']).toBe(1);
    expect(summary.chargedTo.queue).toBe(1);
    expect(summary.chargedTo.none).toBe(2);
    expect(summary.timeoutRate).toBeCloseTo(1 / 3, 10);
  });

  it('reports the window the records cover', () => {
    const summary = summarize(records, { concurrency: 2 });
    expect(summary.window).toEqual({ from: 0, to: 100, durationMs: 100 });
  });
});

describe('capacity accounting', () => {
  const abandoned = (caseId: string, settledAt: number, releasedAt: number): CaseRecord =>
    makeRecord({
      caseId,
      status: 'timed-out',
      charge: 'service',
      admittedAt: 0,
      grantedAt: 0,
      settledAt,
      releasedAt,
      abandoned: true,
    });

  it('charges a lost slot from the reported outcome to the actual release', () => {
    const segments = capacityTimeline([abandoned('a', 30, 130)], 4);
    expect(segments).toEqual([
      { from: 0, to: 30, heldByAbandoned: 0, effectiveConcurrency: 4 },
      { from: 30, to: 130, heldByAbandoned: 1, effectiveConcurrency: 3 },
    ]);
  });

  it('stacks overlapping abandonments', () => {
    const segments = capacityTimeline([abandoned('a', 10, 100), abandoned('b', 40, 60)], 8);
    expect(segments).toEqual([
      { from: 0, to: 10, heldByAbandoned: 0, effectiveConcurrency: 8 },
      { from: 10, to: 40, heldByAbandoned: 1, effectiveConcurrency: 7 },
      { from: 40, to: 60, heldByAbandoned: 2, effectiveConcurrency: 6 },
      { from: 60, to: 100, heldByAbandoned: 1, effectiveConcurrency: 7 },
    ]);
  });

  it('merges adjacent segments that carry the same held count', () => {
    const segments = capacityTimeline([abandoned('a', 10, 40), abandoned('b', 40, 70)], 2);
    expect(segments.map((segment) => segment.heldByAbandoned)).toEqual([0, 1]);
    expect(segments[1]).toEqual({ from: 10, to: 70, heldByAbandoned: 1, effectiveConcurrency: 1 });
  });

  it('never reports a negative effective concurrency', () => {
    const segments = capacityTimeline([abandoned('a', 10, 50), abandoned('b', 10, 50)], 1);
    expect(segments.some((segment) => segment.effectiveConcurrency < 0)).toBe(false);
  });

  it('requires the nominal slot count, which the records do not contain', () => {
    expect(() => capacityTimeline([abandoned('a', 10, 50)], 0)).toThrow(
      /not recoverable from the records themselves/,
    );
  });

  it('reports the time weighted mean of usable capacity', () => {
    // Eight slots. One abandonment holds a slot for half of a 200ms window.
    const records = [
      abandoned('stall', 100, 200),
      makeRecord({ caseId: 'ok', admittedAt: 0, grantedAt: 0, settledAt: 10, releasedAt: 10 }),
    ];
    const summary = summarize(records, { concurrency: 8 });
    expect(summary.capacity.meanEffective).toBeCloseTo(7.5, 10);
    expect(summary.capacity.minEffective).toBe(7);
    expect(summary.capacity.nominal).toBe(8);
  });

  it('totals the slot milliseconds that abandoned work consumed after its outcome', () => {
    const summary = summarize([abandoned('a', 30, 130), abandoned('b', 10, 20)], { concurrency: 4 });
    expect(summary.drag.abandonedCases).toBe(2);
    expect(summary.drag.totalDragMs).toBe(110);
    expect(summary.drag.meanDragMs).toBe(55);
    expect(summary.drag.maxDragMs).toBe(100);
    expect(summary.capacity.slotMsLostToDrag).toBe(110);
  });

  it('separates drag that was measured from drag that was assumed to have ended', () => {
    const measured = abandoned('measured', 10, 60);
    const forced = makeRecord({
      caseId: 'forced',
      status: 'timed-out',
      charge: 'service',
      admittedAt: 0,
      grantedAt: 0,
      settledAt: 10,
      releasedAt: 20,
      releasedBy: 'force',
      abandoned: true,
    });
    const summary = summarize([measured, forced], { concurrency: 4 });
    expect(summary.drag.releasedByTask).toBe(1);
    expect(summary.drag.releasedByForce).toBe(1);
  });

  it('reports full capacity for a run with no abandonments', () => {
    const summary = summarize(
      [makeRecord({ caseId: 'a', admittedAt: 0, grantedAt: 0, settledAt: 10, releasedAt: 10 })],
      { concurrency: 6 },
    );
    expect(summary.capacity.meanEffective).toBe(6);
    expect(summary.capacity.minEffective).toBe(6);
    expect(summary.drag.totalDragMs).toBe(0);
    expect(summary.drag.meanDragMs).toBe(0);
    expect(summary.drag.maxDragMs).toBe(0);
  });

  it('does not divide by zero when every timestamp is identical', () => {
    const summary = summarize(
      [makeRecord({ caseId: 'a', admittedAt: 5, grantedAt: 5, settledAt: 5, releasedAt: 5 })],
      { concurrency: 3 },
    );
    expect(summary.capacity.meanEffective).toBe(3);
    expect(summary.waitShare).toBe(0);
  });
});

describe('attributeTimeouts', () => {
  it('blames capacity when the wait sat behind abandoned work', () => {
    const records = [
      makeRecord({
        caseId: 'stall',
        status: 'timed-out',
        charge: 'service',
        admittedAt: 0,
        grantedAt: 0,
        settledAt: 30,
        releasedAt: 300,
        abandoned: true,
      }),
      makeRecord({
        caseId: 'victim',
        status: 'expired-in-queue',
        charge: 'queue',
        admittedAt: 20,
        grantedAt: null,
        settledAt: 280,
        releasedAt: 280,
      }),
    ];
    const attributions = attributeTimeouts(records);
    const victim = attributions.find((entry) => entry.caseId === 'victim');
    expect(victim?.cause).toBe('capacity-drag');
    expect(victim?.dragOverlapMs).toBe(250);
    expect(victim?.queueWaitMs).toBe(260);
  });

  it('blames the service call when the case never waited', () => {
    const records = [
      makeRecord({
        caseId: 'slow',
        status: 'timed-out',
        charge: 'service',
        admittedAt: 0,
        grantedAt: 0,
        settledAt: 30,
        releasedAt: 40,
        abandoned: true,
      }),
    ];
    expect(attributeTimeouts(records)[0]?.cause).toBe('service-latency');
  });

  it('blames queue pressure when the wait was long but nothing was abandoned', () => {
    const records = [
      makeRecord({ caseId: 'hog', admittedAt: 0, grantedAt: 0, settledAt: 500, releasedAt: 500 }),
      makeRecord({
        caseId: 'waiter',
        status: 'expired-in-queue',
        charge: 'queue',
        admittedAt: 0,
        grantedAt: null,
        settledAt: 400,
        releasedAt: 400,
      }),
    ];
    const waiter = attributeTimeouts(records).find((entry) => entry.caseId === 'waiter');
    expect(waiter?.cause).toBe('queue-pressure');
    expect(waiter?.dragOverlapMs).toBe(0);
  });

  it('calls it mixed when a little drag overlapped a mostly served case', () => {
    const records = [
      makeRecord({
        caseId: 'stall',
        status: 'timed-out',
        charge: 'service',
        admittedAt: 0,
        grantedAt: 0,
        settledAt: 10,
        releasedAt: 20,
        abandoned: true,
      }),
      makeRecord({
        caseId: 'victim',
        status: 'timed-out',
        charge: 'service',
        admittedAt: 0,
        grantedAt: 40,
        settledAt: 140,
        releasedAt: 140,
        abandoned: false,
      }),
    ];
    const victim = attributeTimeouts(records).find((entry) => entry.caseId === 'victim');
    expect(victim?.dragOverlapMs).toBe(10);
    expect(victim?.cause).toBe('mixed');
  });

  it('counts overlapping abandonments once, because a wait is only waited on once', () => {
    const records = [
      makeRecord({
        caseId: 'stall-a',
        status: 'timed-out',
        admittedAt: 0,
        grantedAt: 0,
        settledAt: 10,
        releasedAt: 100,
        abandoned: true,
      }),
      makeRecord({
        caseId: 'stall-b',
        status: 'timed-out',
        admittedAt: 0,
        grantedAt: 0,
        settledAt: 20,
        releasedAt: 90,
        abandoned: true,
      }),
      makeRecord({
        caseId: 'victim',
        status: 'expired-in-queue',
        charge: 'queue',
        admittedAt: 0,
        grantedAt: null,
        settledAt: 120,
        releasedAt: 120,
      }),
    ];
    const victim = attributeTimeouts(records).find((entry) => entry.caseId === 'victim');
    expect(victim?.dragOverlapMs).toBe(90);
  });

  it('leaves completed cases out of the attribution entirely', () => {
    const records = [
      makeRecord({ caseId: 'ok', admittedAt: 0, grantedAt: 0, settledAt: 10, releasedAt: 10 }),
      makeRecord({
        caseId: 'boom',
        status: 'failed',
        admittedAt: 0,
        grantedAt: 0,
        settledAt: 10,
        releasedAt: 10,
      }),
    ];
    expect(attributeTimeouts(records)).toEqual([]);
  });
});

describe('end to end: the self amplifying loop', () => {
  it('reports the capacity loss rather than a rise in model latency', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({
      concurrency: 4,
      serviceDeadlineMs: 100,
      queueDeadlineMs: 200,
      minEffectiveConcurrency: 0,
      clock,
    });

    // Three cases hit a provider stall and never stop. One behaves.
    void pool.submit('stall-1', runaway(clock, 4_000));
    void pool.submit('stall-2', runaway(clock, 4_000));
    void pool.submit('stall-3', runaway(clock, 4_000));
    void pool.submit('normal-0', runaway(clock, 20));

    // Twenty more cases behind them, each of which would be fine on its own.
    for (let i = 1; i <= 20; i++) {
      void pool.submit(`normal-${i}`, runaway(clock, 20));
    }

    await clock.advance(6_000);
    pool.close();
    const records = await pool.drain();
    const summary = summarize(records, { concurrency: 4 });

    expect(summary.cases).toBe(24);
    expect(summary.byStatus['timed-out']).toBe(3);
    // The cases that never even started are the visible damage.
    expect(summary.byStatus['expired-in-queue']).toBeGreaterThan(5);
    // Effective capacity collapsed from four slots to one.
    expect(summary.capacity.minEffective).toBe(1);
    expect(summary.capacity.meanEffective).toBeLessThan(2);
    expect(summary.drag.totalDragMs).toBe(3 * (4_000 - 100));

    // Service time is unremarkable throughout. Every case that was actually
    // served finished inside twenty milliseconds, and the only cases that hit
    // the service deadline are the three that caused all of this.
    const served = records.filter((record) => record.status === 'completed');
    expect(Math.max(...served.map((record) => record.serviceMs))).toBe(20);
    expect(summary.waitShare).toBeGreaterThan(0.5);

    // The report must not describe this as a slow provider. Every case that
    // failed while waiting is attributed to the capacity that never came back.
    const attributions = attributeTimeouts(records);
    const waiters = attributions.filter((entry) => entry.queueWaitMs > 0);
    expect(waiters.length).toBeGreaterThan(5);
    expect(waiters.every((entry) => entry.cause === 'capacity-drag')).toBe(true);
  });
});
