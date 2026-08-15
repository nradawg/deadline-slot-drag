import { VirtualClock, type CaseRecord, type CaseStatus, type CaseTask } from '../src/index.js';

/** A task that finishes after `ms` of virtual time no matter what it is told. */
export function runaway(clock: VirtualClock, ms: number, value = 'ok'): CaseTask<string> {
  return () =>
    new Promise<string>((resolve) => {
      clock.setTimer(ms, () => {
        resolve(value);
      });
    });
}

/** A task that stops `graceMs` after it is told to. */
export function cooperative(clock: VirtualClock, ms: number, graceMs: number): CaseTask<string> {
  return (context) =>
    new Promise<string>((resolve) => {
      let settled = false;
      const finish = (value: string): void => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      clock.setTimer(ms, () => {
        finish('ok');
      });
      context.signal.onAbort(() => {
        clock.setTimer(graceMs, () => {
          finish('aborted');
        });
      });
    });
}

export function failsAfter(clock: VirtualClock, ms: number, error: unknown): CaseTask<string> {
  return () =>
    new Promise<string>((_resolve, reject) => {
      clock.setTimer(ms, () => {
        reject(error);
      });
    });
}

export interface RecordOverrides {
  caseId?: string;
  status?: CaseStatus;
  charge?: CaseRecord['charge'];
  admittedAt?: number;
  grantedAt?: number | null;
  settledAt?: number;
  releasedAt?: number | null;
  releasedBy?: CaseRecord['releasedBy'];
  serviceBudgetMs?: number | null;
  abandoned?: boolean;
}

/**
 * Build a record the way the pool would, so a metrics test can describe a run
 * that would be tedious to produce and derived fields stay consistent.
 */
export function makeRecord(overrides: RecordOverrides = {}): CaseRecord {
  const admittedAt = overrides.admittedAt ?? 0;
  const grantedAt = overrides.grantedAt === undefined ? admittedAt : overrides.grantedAt;
  const settledAt = overrides.settledAt ?? (grantedAt ?? admittedAt) + 10;
  const releasedAt = overrides.releasedAt === undefined ? settledAt : overrides.releasedAt;
  const abandoned = overrides.abandoned ?? false;
  return Object.freeze({
    caseId: overrides.caseId ?? 'case',
    status: overrides.status ?? 'completed',
    charge: overrides.charge ?? 'none',
    admittedAt,
    grantedAt,
    settledAt,
    releasedAt,
    releasedBy: overrides.releasedBy === undefined ? (releasedAt === null ? null : 'task') : overrides.releasedBy,
    queueWaitMs: (grantedAt ?? settledAt) - admittedAt,
    serviceMs: grantedAt === null ? 0 : settledAt - grantedAt,
    totalMs: settledAt - admittedAt,
    serviceBudgetMs: overrides.serviceBudgetMs === undefined ? 100 : overrides.serviceBudgetMs,
    abandoned,
    slotHeldMs: grantedAt === null || releasedAt === null ? null : releasedAt - grantedAt,
    dragMs: abandoned ? (releasedAt === null ? null : releasedAt - settledAt) : 0,
  });
}
