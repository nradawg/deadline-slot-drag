import { describe, expect, it, vi } from 'vitest';
import {
  DeadlinePoolError,
  VirtualClock,
  createDeadlinePool,
  linkAbortController,
  type AbandonEvent,
  type CaseOutcome,
  type Clock,
} from '../src/index.js';
import { cooperative, failsAfter, runaway } from './helpers.js';

describe('construction', () => {
  it('accepts a minimal configuration', () => {
    const pool = createDeadlinePool({ concurrency: 4, serviceDeadlineMs: 100 });
    expect(pool.nominalConcurrency).toBe(4);
    expect(pool.effectiveConcurrency).toBe(4);
  });

  it('refuses a missing options object', () => {
    // @ts-expect-error deliberately calling with no options
    expect(() => createDeadlinePool()).toThrow(/needs an options object/);
  });

  it('refuses a concurrency of zero', () => {
    expect(() => createDeadlinePool({ concurrency: 0, serviceDeadlineMs: 100 })).toThrow(
      /concurrency must be an integer of one or more/,
    );
  });

  it('refuses a fractional concurrency', () => {
    expect(() => createDeadlinePool({ concurrency: 2.5, serviceDeadlineMs: 100 })).toThrow(
      DeadlinePoolError,
    );
  });

  it('refuses a service deadline of zero', () => {
    expect(() => createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 0 })).toThrow(
      /serviceDeadlineMs must be a finite number greater than zero/,
    );
  });

  it('names NaN explicitly, because every comparison against it is false', () => {
    expect(() => createDeadlinePool({ concurrency: 1, serviceDeadlineMs: Number.NaN })).toThrow(
      /NaN/,
    );
    expect(() => createDeadlinePool({ concurrency: 1, serviceDeadlineMs: Number.NaN })).toThrow(
      /would never fire/,
    );
  });

  it('refuses a service floor larger than the service budget', () => {
    expect(() =>
      createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 50, minServiceMs: 80 }),
    ).toThrow(/every submission would be reported as starved/);
  });

  it('refuses a total deadline that cannot clear the service floor', () => {
    expect(() =>
      createDeadlinePool({
        concurrency: 1,
        serviceDeadlineMs: 50,
        minServiceMs: 30,
        totalDeadlineMs: 30,
      }),
    ).toThrow(/Raise totalDeadlineMs above minServiceMs/);
  });

  it('refuses a negative queue depth', () => {
    expect(() =>
      createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 50, maxQueueDepth: -1 }),
    ).toThrow(/maxQueueDepth must be an integer of zero or more/);
  });

  it('refuses a capacity floor above the slot count', () => {
    expect(() =>
      createDeadlinePool({ concurrency: 2, serviceDeadlineMs: 50, minEffectiveConcurrency: 3 }),
    ).toThrow(/would refuse the very first submission/);
  });

  it('refuses a clock that cannot arm timers', () => {
    const clock = { now: () => 0 } as unknown as Clock;
    expect(() => createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 50, clock })).toThrow(
      /must provide now\(\) and setTimer\(\)/,
    );
  });

  it('refuses a clock whose first reading is not finite', () => {
    const clock: Clock = { now: () => Number.NaN, setTimer: () => () => {} };
    expect(() => createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 50, clock })).toThrow(
      /non finite reading/,
    );
  });
});

describe('submission guards', () => {
  const build = (): ReturnType<typeof createDeadlinePool> =>
    createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 50, clock: new VirtualClock() });

  it('refuses an empty case id', () => {
    expect(() => build().submit('', () => 1)).toThrow(/non empty string/);
  });

  it('refuses a task that is not a function', () => {
    // @ts-expect-error deliberately passing a non function
    expect(() => build().submit('a', 'not a function')).toThrow(/must be a function/);
  });

  it('refuses a duplicate case id, naming the double counting it would cause', () => {
    const pool = build();
    void pool.submit('a', () => 1);
    expect(() => pool.submit('a', () => 2)).toThrow(/submitted twice/);
    expect(() => pool.submit('a', () => 2)).toThrow(/count one of them twice/);
  });

  it('refuses work after close', () => {
    const pool = build();
    pool.close();
    expect(() => pool.submit('a', () => 1)).toThrow(/after close\(\) was called/);
  });

  it('refuses work once the queue is full', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({
      concurrency: 1,
      serviceDeadlineMs: 500,
      maxQueueDepth: 1,
      clock,
    });
    void pool.submit('running', runaway(clock, 100));
    void pool.submit('waiting', runaway(clock, 10));
    expect(() => pool.submit('rejected', runaway(clock, 10))).toThrow(/maxQueueDepth is 1/);
    await clock.advance(200);
  });

  it('refuses a record lookup for an unknown case', () => {
    expect(() => build().record('nope')).toThrow(/was ever submitted to this pool/);
  });
});

describe('the deadline starts when a slot is granted, not when the case is enqueued', () => {
  it('gives a case its full budget after a long wait', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 50, clock });

    // Two well behaved cases ahead of it, each finishing comfortably inside
    // the budget, still add up to a wait that is longer than the budget.
    const first = pool.submit('first', runaway(clock, 45));
    const second = pool.submit('second', runaway(clock, 45));
    const waiter = pool.submit('waiter', runaway(clock, 40));

    await clock.advance(200);

    expect((await first).status).toBe('completed');
    expect((await second).status).toBe('completed');
    // A harness that armed the timer at enqueue would have killed this case at
    // t=50, while it was still sitting in the queue having done nothing.
    const outcome = await waiter;
    expect(outcome.status).toBe('completed');
    expect(outcome.record.grantedAt).toBe(90);
    expect(outcome.record.queueWaitMs).toBe(90);
    expect(outcome.record.serviceMs).toBe(40);
    expect(outcome.record.totalMs).toBe(130);
    expect(outcome.record.serviceBudgetMs).toBe(50);
  });

  it('keeps queue wait out of the service budget even when the wait exceeds it many times over', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 30, clock });
    void pool.submit('hog', runaway(clock, 1000));
    const late = pool.submit('late', runaway(clock, 25));
    await clock.advance(2000);
    const outcome = await late;
    expect(outcome.status).toBe('completed');
    expect(outcome.record.queueWaitMs).toBe(1000);
    expect(outcome.record.serviceMs).toBe(25);
  });

  it('hands the task a context describing the budget it actually received', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 60, clock });
    void pool.submit('blocker', runaway(clock, 20));

    let seen: { deadlineAt: number; budgetMs: number; queueWaitMs: number; grantedAt: number } | null =
      null;
    void pool.submit('observed', (context) => {
      seen = {
        deadlineAt: context.deadlineAt,
        budgetMs: context.budgetMs,
        queueWaitMs: context.queueWaitMs,
        grantedAt: context.grantedAt,
      };
      return 'done';
    });

    await clock.advance(50);
    expect(seen).toEqual({ deadlineAt: 80, budgetMs: 60, queueWaitMs: 20, grantedAt: 20 });
  });

  it('grants slots in submission order', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 500, clock });
    const granted: string[] = [];
    for (const id of ['a', 'b', 'c', 'd']) {
      void pool.submit(id, (context) => {
        granted.push(context.caseId);
        return new Promise<string>((resolve) => {
          clock.setTimer(10, () => resolve('ok'));
        });
      });
    }
    await clock.advance(100);
    expect(granted).toEqual(['a', 'b', 'c', 'd']);
  });

  it('never grants more slots than the pool has', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 3, serviceDeadlineMs: 500, clock });
    let inFlight = 0;
    let peak = 0;
    for (let i = 0; i < 12; i++) {
      void pool.submit(`case-${i}`, () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        return new Promise<string>((resolve) => {
          clock.setTimer(10 + (i % 4), () => {
            inFlight--;
            resolve('ok');
          });
        });
      });
    }
    await clock.advance(500);
    expect(peak).toBe(3);
  });
});

describe('outcomes', () => {
  it('reports a completed case with no drag', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 100, clock });
    const promise = pool.submit('a', runaway(clock, 10, 'value'));
    await clock.advance(50);
    const outcome = await promise;
    expect(outcome.status).toBe('completed');
    if (outcome.status !== 'completed') throw new Error('unreachable');
    expect(outcome.value).toBe('value');
    expect(outcome.record.dragMs).toBe(0);
    expect(outcome.record.releasedBy).toBe('task');
    expect(outcome.record.abandoned).toBe(false);
    expect(outcome.record.charge).toBe('none');
  });

  it('reports a rejected task as failed and carries the error through', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 100, clock });
    const boom = new Error('provider said no');
    const promise = pool.submit('a', failsAfter(clock, 10, boom));
    await clock.advance(50);
    const outcome = await promise;
    expect(outcome.status).toBe('failed');
    if (outcome.status !== 'failed') throw new Error('unreachable');
    expect(outcome.error).toBe(boom);
    expect(outcome.record.serviceMs).toBe(10);
  });

  it('reports a synchronous throw as failed rather than letting it escape submit', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 100, clock });
    const promise = pool.submit('a', () => {
      throw new Error('bad argument');
    });
    await clock.advance(1);
    const outcome = await promise;
    expect(outcome.status).toBe('failed');
    expect(outcome.record.serviceMs).toBe(0);
  });

  it('does not reject the submit promise for a timeout, because that would lose the record', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 20, clock });
    const promise = pool.submit('a', runaway(clock, 100));
    await clock.advance(30);
    await expect(promise).resolves.toMatchObject({ status: 'timed-out' });
    await clock.advance(200);
  });
});

describe('abandonment holds capacity that the naive pool hands back', () => {
  it('reports the timeout on time and keeps the slot held', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 50, clock });
    const stalled = pool.submit('stalled', runaway(clock, 500));
    const queued = pool.submit('queued', runaway(clock, 10));

    await clock.advance(60);

    const outcome = await stalled;
    expect(outcome.status).toBe('timed-out');
    if (outcome.status !== 'timed-out') throw new Error('unreachable');
    expect(outcome.charge).toBe('service');
    expect(outcome.record.settledAt).toBe(50);
    expect(outcome.record.abandoned).toBe(true);
    expect(outcome.record.releasedAt).toBe(null);
    expect(outcome.record.dragMs).toBe(null);

    // The queued case must still be queued. A pool that released the slot at
    // the race would have started it here, while the stalled request is still
    // consuming the only worker.
    const stats = pool.stats();
    expect(stats.queued).toBe(1);
    expect(stats.running).toBe(0);
    expect(stats.heldByAbandoned).toBe(1);
    expect(stats.effectiveConcurrency).toBe(0);

    await clock.advance(600);
    expect((await queued).record.grantedAt).toBe(500);
  });

  it('records drag from the reported outcome to the actual release', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 50, clock });
    void pool.submit('stalled', runaway(clock, 200));
    await clock.advance(300);
    const record = pool.record('stalled');
    expect(record.settledAt).toBe(50);
    expect(record.releasedAt).toBe(200);
    expect(record.dragMs).toBe(150);
    expect(record.slotHeldMs).toBe(200);
    expect(record.serviceMs).toBe(50);
  });

  it('drops effective concurrency once per abandonment', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({
      concurrency: 3,
      serviceDeadlineMs: 50,
      minEffectiveConcurrency: 0,
      clock,
    });
    void pool.submit('a', runaway(clock, 900));
    void pool.submit('b', runaway(clock, 900));
    void pool.submit('c', runaway(clock, 900));
    expect(pool.effectiveConcurrency).toBe(3);
    await clock.advance(60);
    expect(pool.effectiveConcurrency).toBe(0);
    expect(pool.stats().heldByAbandoned).toBe(3);
    await clock.advance(1000);
    expect(pool.effectiveConcurrency).toBe(3);
  });

  it('refuses new work once drag has eaten the usable slots, and names the holders', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 2, serviceDeadlineMs: 40, clock });
    void pool.submit('stall-1', runaway(clock, 900));
    void pool.submit('stall-2', runaway(clock, 900));
    await clock.advance(50);
    expect(() => pool.submit('next', runaway(clock, 5))).toThrow(DeadlinePoolError);
    expect(() => pool.submit('next', runaway(clock, 5))).toThrow(/stall-1, stall-2/);
    expect(() => pool.submit('next', runaway(clock, 5))).toThrow(
      /timeouts caused by this pool rather than by the system under test/,
    );
    await clock.advance(1000);
  });

  it('allows the guard to be switched off for a harness that wants the pileup', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({
      concurrency: 1,
      serviceDeadlineMs: 40,
      minEffectiveConcurrency: 0,
      clock,
    });
    void pool.submit('stall', runaway(clock, 900));
    await clock.advance(50);
    expect(() => pool.submit('next', runaway(clock, 5))).not.toThrow();
    await clock.advance(1000);
  });

  it('notifies an observer at the moment capacity is lost', async () => {
    const clock = new VirtualClock();
    const abandons: AbandonEvent[] = [];
    const pool = createDeadlinePool({
      concurrency: 2,
      serviceDeadlineMs: 30,
      minEffectiveConcurrency: 0,
      clock,
      onAbandon: (event) => abandons.push(event),
    });
    void pool.submit('a', runaway(clock, 500));
    void pool.submit('b', runaway(clock, 500));
    await clock.advance(40);
    expect(abandons.map((event) => event.caseId)).toEqual(['a', 'b']);
    expect(abandons[1]?.effectiveConcurrency).toBe(0);
    expect(abandons[0]?.at).toBe(30);
    await clock.advance(600);
  });

  it('reports every capacity change, in both directions', async () => {
    const clock = new VirtualClock();
    const seen: number[] = [];
    const pool = createDeadlinePool({
      concurrency: 2,
      serviceDeadlineMs: 30,
      minEffectiveConcurrency: 0,
      clock,
      onCapacityChange: (event) => seen.push(event.effectiveConcurrency),
    });
    void pool.submit('a', runaway(clock, 100));
    void pool.submit('b', runaway(clock, 200));
    await clock.advance(300);
    expect(seen).toEqual([1, 0, 1, 2]);
  });

  it('aborts the signal with a reason that says the slot is still held', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 25, clock });
    let reason: string | null = null;
    void pool.submit('a', (context) => {
      context.signal.onAbort((value) => {
        reason = value;
      });
      return new Promise<string>((resolve) => {
        clock.setTimer(100, () => resolve('ok'));
      });
    });
    await clock.advance(30);
    expect(reason).toMatch(/exceeded its service budget/);
    expect(reason).toMatch(/not reusable until this task actually stops/);
    await clock.advance(200);
  });

  it('gives a listener registered after the abort the reason immediately', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 25, clock });
    let signalRef: { aborted: boolean; onAbort: (l: (r: string) => void) => () => void } | null = null;
    void pool.submit('a', (context) => {
      signalRef = context.signal;
      return new Promise<string>((resolve) => {
        clock.setTimer(100, () => resolve('ok'));
      });
    });
    await clock.advance(30);
    const captured = signalRef as unknown as {
      aborted: boolean;
      onAbort: (l: (r: string) => void) => () => void;
    };
    expect(captured.aborted).toBe(true);
    let late: string | null = null;
    captured.onAbort((value) => {
      late = value;
    });
    expect(late).toMatch(/exceeded its/);
    await clock.advance(200);
  });

  it('bridges the signal onto a platform AbortController', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 25, clock });
    const aborts: unknown[] = [];
    void pool.submit('a', (context) => {
      linkAbortController(context.signal, {
        abort: (reason?: unknown) => aborts.push(reason),
      });
      return new Promise<string>((resolve) => {
        clock.setTimer(100, () => resolve('ok'));
      });
    });
    await clock.advance(30);
    expect(aborts).toHaveLength(1);
    await clock.advance(200);
  });

  it('survives a listener that throws, because the throw would land inside a timer', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 25, clock });
    let second = false;
    const promise = pool.submit('a', (context) => {
      context.signal.onAbort(() => {
        throw new Error('listener exploded');
      });
      context.signal.onAbort(() => {
        second = true;
      });
      return new Promise<string>((resolve) => {
        clock.setTimer(100, () => resolve('ok'));
      });
    });
    await clock.advance(30);
    expect(second).toBe(true);
    expect((await promise).status).toBe('timed-out');
    await clock.advance(200);
  });

  it('measures a small drag when the task actually honours the abort', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 40, clock });
    void pool.submit('polite', cooperative(clock, 1000, 5));
    await clock.advance(100);
    const record = pool.record('polite');
    expect(record.status).toBe('timed-out');
    expect(record.dragMs).toBe(5);
    expect(pool.effectiveConcurrency).toBe(1);
  });
});

describe('forceRelease', () => {
  it('reclaims a held slot and records that the release was assumed', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 40, clock });
    void pool.submit('stalled', runaway(clock, 5000));
    const queued = pool.submit('queued', runaway(clock, 10));
    await clock.advance(50);
    expect(pool.stats().queued).toBe(1);

    const record = pool.forceRelease('stalled', 'provider confirmed the request was dropped');
    expect(record.releasedBy).toBe('force');
    expect(record.releasedAt).toBe(50);
    expect(record.dragMs).toBe(10);

    await clock.advance(70);
    expect((await queued).record.grantedAt).toBe(50);
  });

  it('is idempotent when the task eventually settles anyway', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 40, clock });
    void pool.submit('stalled', runaway(clock, 300));
    await clock.advance(50);
    pool.forceRelease('stalled');
    await clock.advance(400);
    const record = pool.record('stalled');
    expect(record.releasedBy).toBe('force');
    expect(record.releasedAt).toBe(50);
  });

  it('refuses a case that is still running inside its deadline', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 400, clock });
    void pool.submit('running', runaway(clock, 100));
    await clock.advance(10);
    expect(() => pool.forceRelease('running')).toThrow(/still running inside its deadline/);
    await clock.advance(200);
  });

  it('refuses a case that is still waiting for a slot', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 400, clock });
    void pool.submit('running', runaway(clock, 100));
    void pool.submit('waiting', runaway(clock, 10));
    await clock.advance(10);
    expect(() => pool.forceRelease('waiting')).toThrow(/still waiting in the queue and holds no slot/);
    await clock.advance(200);
  });

  it('refuses a case that already released', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 400, clock });
    void pool.submit('done', runaway(clock, 10));
    await clock.advance(20);
    expect(() => pool.forceRelease('done')).toThrow(/already released its slot/);
  });

  it('refuses an unknown case', () => {
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 40 });
    expect(() => pool.forceRelease('ghost')).toThrow(/has never seen/);
  });
});

describe('queue and total deadlines', () => {
  it('drops a case that waited too long without ever starting it', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({
      concurrency: 1,
      serviceDeadlineMs: 50,
      queueDeadlineMs: 30,
      clock,
    });
    void pool.submit('blocker', runaway(clock, 200));
    const started = vi.fn();
    const dropped = pool.submit('dropped', () => {
      started();
      return 'never';
    });
    await clock.advance(40);
    const outcome = await dropped;
    expect(outcome.status).toBe('expired-in-queue');
    expect(started).not.toHaveBeenCalled();
    expect(outcome.record.grantedAt).toBe(null);
    expect(outcome.record.charge).toBe('queue');
    expect(outcome.record.queueWaitMs).toBe(30);
    expect(outcome.record.serviceMs).toBe(0);
    expect(outcome.record.releasedAt).toBe(30);
    await clock.advance(300);
  });

  it('shortens the service budget under a total deadline and charges the timeout to it', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({
      concurrency: 1,
      serviceDeadlineMs: 50,
      totalDeadlineMs: 80,
      clock,
    });
    void pool.submit('blocker', runaway(clock, 60));
    const late = pool.submit('late', runaway(clock, 500));
    await clock.advance(100);
    const outcome = await late;
    expect(outcome.status).toBe('timed-out');
    if (outcome.status !== 'timed-out') throw new Error('unreachable');
    expect(outcome.charge).toBe('total');
    expect(outcome.record.serviceBudgetMs).toBe(20);
    expect(outcome.record.settledAt).toBe(80);
    await clock.advance(600);
  });

  it('leaves the service budget alone when the total deadline is not the binding one', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({
      concurrency: 1,
      serviceDeadlineMs: 50,
      totalDeadlineMs: 5000,
      clock,
    });
    void pool.submit('blocker', runaway(clock, 60));
    const late = pool.submit('late', runaway(clock, 500));
    await clock.advance(200);
    const outcome = await late;
    expect(outcome.record.serviceBudgetMs).toBe(50);
    if (outcome.status !== 'timed-out') throw new Error('expected a timeout');
    expect(outcome.charge).toBe('service');
    await clock.advance(600);
  });

  it('reports a case as starved rather than starting it with a useless budget', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({
      concurrency: 1,
      serviceDeadlineMs: 50,
      totalDeadlineMs: 80,
      minServiceMs: 25,
      clock,
    });
    void pool.submit('blocker', runaway(clock, 70));
    const started = vi.fn();
    const starved = pool.submit('starved', () => {
      started();
      return 'never';
    });
    await clock.advance(100);
    const outcome = await starved;
    expect(outcome.status).toBe('starved');
    expect(outcome.record.charge).toBe('total');
    expect(outcome.record.grantedAt).toBe(null);
    expect(outcome.record.settledAt).toBe(55);
    expect(started).not.toHaveBeenCalled();
  });

  it('ignores the queue timer once the case has been granted a slot', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({
      concurrency: 1,
      serviceDeadlineMs: 50,
      totalDeadlineMs: 80,
      minServiceMs: 25,
      clock,
    });
    // The blocker finishes at exactly the instant the queue timer would fire,
    // and the grant is sequenced first, so the queued case must be served
    // rather than reported as starved.
    void pool.submit('blocker', runaway(clock, 55));
    const served = pool.submit('served', runaway(clock, 10));
    await clock.advance(100);
    const outcome = await served;
    expect(outcome.status).toBe('completed');
    expect(outcome.record.grantedAt).toBe(55);
    expect(outcome.record.serviceBudgetMs).toBe(25);
  });

  it('uses the queue deadline when it binds before the total deadline', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({
      concurrency: 1,
      serviceDeadlineMs: 50,
      totalDeadlineMs: 500,
      queueDeadlineMs: 20,
      clock,
    });
    void pool.submit('blocker', runaway(clock, 200));
    const dropped = pool.submit('dropped', runaway(clock, 10));
    await clock.advance(30);
    const outcome = await dropped;
    expect(outcome.status).toBe('expired-in-queue');
    expect(outcome.record.charge).toBe('queue');
    await clock.advance(300);
  });
});

describe('records, stats and draining', () => {
  it('lists settled cases in admission order and omits the ones still in flight', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 500, clock });
    void pool.submit('first', runaway(clock, 10));
    void pool.submit('second', runaway(clock, 10));
    void pool.submit('third', runaway(clock, 10));
    await clock.advance(25);
    expect(pool.records().map((record) => record.caseId)).toEqual(['first', 'second']);
    await clock.advance(50);
    expect(pool.records().map((record) => record.caseId)).toEqual(['first', 'second', 'third']);
  });

  it('reports counts that add up while work is in flight', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({
      concurrency: 2,
      serviceDeadlineMs: 40,
      minEffectiveConcurrency: 0,
      clock,
    });
    void pool.submit('a', runaway(clock, 500));
    void pool.submit('b', runaway(clock, 500));
    void pool.submit('c', runaway(clock, 5));
    await clock.advance(45);
    const stats = pool.stats();
    expect(stats.admitted).toBe(3);
    expect(stats.settled).toBe(2);
    expect(stats.released).toBe(0);
    expect(stats.queued).toBe(1);
    expect(stats.heldByAbandoned).toBe(2);
    expect(stats.closed).toBe(false);
    await clock.advance(600);
  });

  it('drains only after held slots come back, not when the outcomes resolve', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 30, clock });
    const outcome = pool.submit('stalled', runaway(clock, 400));
    await clock.advance(40);
    await outcome;

    let drained = false;
    const draining = pool.drain().then((records) => {
      drained = true;
      return records;
    });
    await clock.advance(100);
    expect(drained).toBe(false);

    await clock.advance(400);
    const records = await draining;
    expect(drained).toBe(true);
    expect(records).toHaveLength(1);
    expect(records[0]?.releasedAt).toBe(400);
  });

  it('drains immediately when the pool is already idle', async () => {
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 30 });
    await expect(pool.drain()).resolves.toEqual([]);
  });

  it('drains after a forced release', async () => {
    const clock = new VirtualClock();
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 30, clock });
    void pool.submit('stalled', runaway(clock, 100_000));
    await clock.advance(40);
    pool.close();
    pool.forceRelease('stalled');
    const records = await pool.drain();
    expect(records).toHaveLength(1);
    expect(records[0]?.releasedBy).toBe('force');
  });
});

describe('a clock that misbehaves', () => {
  it('clamps a backwards reading instead of publishing a negative duration', async () => {
    const base = new VirtualClock(10_000);
    let skew = 0;
    const clock: Clock = {
      now: () => base.now() + skew,
      setTimer: (delayMs, fn) => base.setTimer(delayMs, fn),
    };
    const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 100, clock });
    const promise = pool.submit('a', runaway(base, 20));
    await base.advance(5);
    skew = -5_000;
    await base.advance(30);

    const outcome: CaseOutcome<string> = await promise;
    expect(outcome.status).toBe('completed');
    expect(outcome.record.serviceMs).toBeGreaterThanOrEqual(0);
    expect(outcome.record.totalMs).toBeGreaterThanOrEqual(0);
    expect(pool.stats().clockRegressions).toBeGreaterThan(0);
  });
});
