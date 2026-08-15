import { describe, expect, it } from 'vitest';
import { DeadlinePoolError, VirtualClock, systemClock } from '../src/index.js';

describe('VirtualClock', () => {
  it('starts at zero and reports the instant it was advanced to', async () => {
    const clock = new VirtualClock();
    expect(clock.now()).toBe(0);
    await clock.advance(250);
    expect(clock.now()).toBe(250);
  });

  it('accepts an explicit origin', () => {
    expect(new VirtualClock(1_700_000_000_000).now()).toBe(1_700_000_000_000);
  });

  it('refuses a non finite origin because every duration is a difference of readings', () => {
    expect(() => new VirtualClock(Number.NaN)).toThrow(DeadlinePoolError);
    expect(() => new VirtualClock(Number.NaN)).toThrow(/finite instant/);
  });

  it('fires timers in instant order', async () => {
    const clock = new VirtualClock();
    const fired: string[] = [];
    clock.setTimer(30, () => fired.push('c'));
    clock.setTimer(10, () => fired.push('a'));
    clock.setTimer(20, () => fired.push('b'));
    await clock.advance(50);
    expect(fired).toEqual(['a', 'b', 'c']);
  });

  it('breaks ties by insertion order rather than leaving it to chance', async () => {
    const clock = new VirtualClock();
    const fired: string[] = [];
    clock.setTimer(10, () => fired.push('first'));
    clock.setTimer(10, () => fired.push('second'));
    clock.setTimer(10, () => fired.push('third'));
    await clock.advance(10);
    expect(fired).toEqual(['first', 'second', 'third']);
  });

  it('sets the clock to each timer instant before running it', async () => {
    const clock = new VirtualClock();
    const seen: number[] = [];
    clock.setTimer(10, () => seen.push(clock.now()));
    clock.setTimer(35, () => seen.push(clock.now()));
    await clock.advance(100);
    expect(seen).toEqual([10, 35]);
    expect(clock.now()).toBe(100);
  });

  it('runs timers scheduled from inside a timer callback within the same advance', async () => {
    const clock = new VirtualClock();
    const fired: number[] = [];
    clock.setTimer(10, () => {
      fired.push(clock.now());
      clock.setTimer(5, () => fired.push(clock.now()));
    });
    await clock.advance(100);
    expect(fired).toEqual([10, 15]);
  });

  it('does not fire timers past the target instant', async () => {
    const clock = new VirtualClock();
    let fired = false;
    clock.setTimer(100, () => {
      fired = true;
    });
    await clock.advance(99);
    expect(fired).toBe(false);
    expect(clock.pending).toBe(1);
    await clock.advance(1);
    expect(fired).toBe(true);
  });

  it('cancels a timer so it never runs', async () => {
    const clock = new VirtualClock();
    let fired = false;
    const cancel = clock.setTimer(10, () => {
      fired = true;
    });
    cancel();
    await clock.advance(100);
    expect(fired).toBe(false);
    expect(clock.pending).toBe(0);
  });

  it('clamps a negative delay to zero rather than refusing it', async () => {
    const clock = new VirtualClock();
    let firedAt = -1;
    clock.setTimer(-40, () => {
      firedAt = clock.now();
    });
    await clock.advance(0);
    expect(firedAt).toBe(0);
  });

  it('reports the next armed instant', () => {
    const clock = new VirtualClock(100);
    expect(clock.nextTimerAt).toBe(null);
    clock.setTimer(25, () => {});
    clock.setTimer(5, () => {});
    expect(clock.nextTimerAt).toBe(105);
  });

  it('refuses to move time backwards', async () => {
    const clock = new VirtualClock();
    await clock.advance(100);
    await expect(clock.advance(-1)).rejects.toThrow(/non decreasing/);
    await expect(clock.advanceTo(50)).rejects.toThrow(/non decreasing/);
  });

  it('refuses a non finite advance', async () => {
    const clock = new VirtualClock();
    await expect(clock.advance(Number.NaN)).rejects.toThrow(DeadlinePoolError);
  });

  it('lets promise continuations run between timer firings', async () => {
    const clock = new VirtualClock();
    const order: string[] = [];
    clock.setTimer(10, () => {
      order.push('timer-10');
      void Promise.resolve().then(() => {
        order.push('microtask-after-10');
      });
    });
    clock.setTimer(20, () => order.push('timer-20'));
    await clock.advance(30);
    expect(order).toEqual(['timer-10', 'microtask-after-10', 'timer-20']);
  });
});

describe('systemClock', () => {
  it('reports a finite instant and fires a real timer', async () => {
    expect(Number.isFinite(systemClock.now())).toBe(true);
    await new Promise<void>((resolve) => {
      systemClock.setTimer(1, resolve);
    });
  });

  it('cancels a real timer', async () => {
    let fired = false;
    const cancel = systemClock.setTimer(1, () => {
      fired = true;
    });
    cancel();
    await new Promise<void>((resolve) => {
      systemClock.setTimer(10, resolve);
    });
    expect(fired).toBe(false);
  });
});
