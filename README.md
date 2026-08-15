# deadline-slot-drag

Give each case its own deadline over a bounded worker pool, start that deadline when the case gets a worker, and stop pretending a slot came back just because a timer fired.

```ts
import { createDeadlinePool, summarize, attributeTimeouts } from 'deadline-slot-drag';

const pool = createDeadlinePool({
  concurrency: 8,
  serviceDeadlineMs: 30_000,   // charged from the slot grant
  queueDeadlineMs: 60_000,     // charged from admission, optional
});

const outcomes = await Promise.all(
  cases.map((c) =>
    pool.submit(c.id, ({ signal, budgetMs }) => callModel(c, { signal, budgetMs })),
  ),
);

pool.close();
const records = await pool.drain();     // waits for abandoned work, not just outcomes
const summary = summarize(records, { concurrency: 8 });

summary.service?.p95;          // time on a worker
summary.queueWait.p95;         // time waiting for one
summary.capacity.meanEffective // 5.2 of a nominal 8
summary.drag.totalDragMs;      // slot milliseconds burned after the timeouts were reported
```

An outcome is a discriminated union, never a rejection:

```ts
if (outcome.status === 'timed-out') {
  outcome.charge;              // 'service' or 'total'
  outcome.record.queueWaitMs;  // what the case waited before it got to try
  outcome.record.dragMs;       // null while the abandoned work is still running
}
```

## Racing the work against a sleep settles the race, not the work

The four line version of this problem looks finished:

```ts
const result = await Promise.race([
  run(input),
  sleep(30_000).then(() => TIMEOUT),
]);
```

Wrap that in a semaphore and two separate defects appear, neither of which produces an error.

**The timer starts at the wrong instant.** The obvious harness acquires the semaphore inside the raced promise, or races the whole submission, so the thirty second budget starts when the case is enqueued. With eight workers, two hundred cases averaging two seconds each and one provider stall, a case can sit twenty three seconds in the queue and receive seven seconds of its budget. Its record says thirty thousand milliseconds and seventy seven percent of that is waiting. Nothing in the record says so, so p95 latency and the timeout rate both move whenever concurrency changes, with no code change to explain it.

**`Promise.race` does not cancel the loser.** `run(input)` is still open, still holding a socket, still consuming whatever worker it was given. The `finally` that releases the semaphore runs at the race, so the pool hands that slot to the next case while the first one is still using it. After three abandonments an eight slot pool is really a five slot pool. Queue wait grows, more cases blow their deadlines, each of those holds another slot, and the timeout rate climbs from about one percent to nineteen. Every number in the resulting report is consistent with every other number, and the rerun on a quiet machine comes back green because the stall does not recur.

## What this does instead

### The budget is armed at the grant

`serviceDeadlineMs` is measured from the instant a slot is granted. Queue wait is measured too, on its own field, and it is never subtracted from anything:

```ts
const pool = createDeadlinePool({ concurrency: 1, serviceDeadlineMs: 50 });
// two well behaved cases ahead of it, 45ms each
const outcome = await pool.submit('waiter', work);

outcome.record.queueWaitMs;  // 90
outcome.record.serviceMs;    // 40
outcome.status;              // 'completed'
```

Ninety milliseconds of waiting against a fifty millisecond budget, and the case completes, because it received the fifty milliseconds it was promised. The naive harness reports this case as a timeout at t=50, while it is still sitting in the queue having done nothing.

If you genuinely have an end to end objective, say so with `totalDeadlineMs`. Then the granted budget is the smaller of the two, the record carries the `serviceBudgetMs` the case actually received, and a timeout is charged to `total` rather than to `service` so the two causes never merge into one figure.

### A slot comes back when the work stops

The outcome is delivered at the deadline, on time. The slot is not. It moves into a held set and stays there until the task settles or you say otherwise:

```ts
await clock.advance(60);      // the 50ms deadline has fired

pool.stats();
// { running: 0, queued: 1, heldByAbandoned: 1, effectiveConcurrency: 0 }
```

The queued case is still queued. That is the entire correction: there is no worker free, so nothing starts. `effectiveConcurrency` is nominal concurrency minus abandoned holds, and `onAbandon` fires the moment a slot is lost.

Two escape hatches, both explicit:

- `minEffectiveConcurrency` (default 1) refuses new submissions once drag has eaten the pool. The error names the cases holding the slots. Queueing more work at that point produces timeouts caused by the harness, and those are the ones that get written up as model latency.
- `forceRelease(caseId)` reclaims a slot when you know the work is gone. It refuses anything that is not actually abandoned, and it stamps the record `releasedBy: 'force'` so the summary can separate drag that was measured from drag that was assumed to have ended.

`drain()` waits for held slots, not just for the outcome promises. Awaiting the outcomes and summarising there reports a drag of zero, because none of the abandoned cases has a release timestamp yet.

### A case that had no chance is not reported as a timeout

Two statuses exist for work that never ran:

- `expired-in-queue` when `queueDeadlineMs` elapsed before a slot appeared. The task function is never called.
- `starved` when a slot finally appeared with less than `minServiceMs` left under the total deadline. Starting a case with four seconds of a thirty second budget and killing it four seconds later produces a timeout that says nothing about the provider.

### The summary refuses the numbers it cannot stand behind

`summarize` throws rather than publish three specific plausible looking figures:

- **A record set with slots still held**, unless you pass `allowUnreleased: true`. The drag would come back as zero and zero is the most misleading value that field can take.
- **A record set describing more simultaneous slot holders than the pool had slots.** That is arithmetically impossible for a correct run and it is the fingerprint of releasing the slot at the timeout: the abandoned request keeps a worker while the pool starts another case in its place. It is checked with a sweep over `grantedAt` to `releasedAt`, releases ordered before grants at the same instant.
- **A percentile of an empty sample, or one containing NaN.** A single non finite duration sorts to one end and takes the tail percentiles with it.

There is no `summary.latency`. There is `queueWait`, `service` and `total`, each named for what it measures, and percentiles are nearest rank rather than interpolated, because a bounded pool under stall produces a bimodal distribution and interpolating invents a latency that no case experienced.

`attributeTimeouts` answers the question the report gets wrong. For every case that did not finish, it measures how much of that case's wait overlapped slots held by abandoned work, and returns `capacity-drag`, `queue-pressure`, `service-latency` or `mixed`. Overlapping abandonments are counted once: two dead slots over the same second cost that case one second.

## Cancellation

`context.signal` is a small local type rather than a platform `AbortSignal`, because this package has no dependencies at all, including type-only ones. `linkAbortController` bridges it in one call:

```ts
pool.submit(id, (context) => {
  const controller = new AbortController();
  linkAbortController(context.signal, controller);
  return fetch(url, { signal: controller.signal });
});
```

Aborting is a request, not a guarantee, which is why the slot accounting does not depend on it. A task that honours the abort in five milliseconds records five milliseconds of drag. A task that ignores it records however long it actually took.

## Testing your own deadlines

`VirtualClock` implements the same `Clock` interface as `systemClock` and only moves when you move it. A deadline test that sleeps for real is a test whose result depends on how loaded the machine is, which is the failure this module is about.

```ts
const clock = new VirtualClock();
const pool = createDeadlinePool({ concurrency: 2, serviceDeadlineMs: 50, clock });
void pool.submit('stalls', neverStops);
await clock.advance(60);
```

Timer ties break by insertion order rather than by chance, because the ordering is load bearing: a slot released and a case granted in the same millisecond must be observed in that order or the pool briefly appears to be over capacity.

## Known limitations

**Drag is measured, not prevented.** Nothing here can stop an in flight HTTP request. The module bounds how wrong your report can be about capacity, not how much capacity you lose. If a provider hangs and your task never settles, `drain()` waits forever on purpose, and `forceRelease` is how you make the decision to stop waiting explicit and recorded.

**The clock is read, not trusted.** `Date.now()` is not monotonic, and an NTP correction mid run would otherwise produce negative durations that quietly lower every mean they touch. A backwards reading is clamped to the previous one and counted in `stats().clockRegressions` rather than thrown, because most clock reads happen inside a timer callback where a throw has no caller to catch it. Clamped readings compress the affected durations toward zero, so a non zero regression count means the numbers are approximate and should be rerun against a monotonic source.

**Everything is single process and in memory.** There is no coordination across workers or machines. A pool of eight here means eight in this process, and running four copies gives you thirty two.

**The attribution thresholds are judgement calls.** A case is blamed on capacity drag when at least half of its wait overlapped an abandoned slot. That cut is stated in one function so you can disagree with it explicitly rather than discover it by experiment, but it is a heuristic and not a measurement.

**Queue wait is FIFO with no priority.** There is no fairness policy, no aging, no per tenant share. Cases are granted in submission order.

## Test

```bash
npm install
npm test   # 117 tests: budget anchoring, abandonment, capacity drag, refusals
```

## License

MIT
