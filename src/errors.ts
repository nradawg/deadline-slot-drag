/**
 * One error type, carrying a machine readable code and a message that says
 * what went wrong, why it matters, and what to do about it.
 *
 * The codes exist so a caller can branch without matching on prose. The prose
 * exists because most of these conditions are discovered by a person reading a
 * stack trace at the point where a benchmark refused to start, and "invalid
 * options" tells that person nothing they did not already know.
 */

export type DeadlinePoolErrorCode =
  | 'invalid-options'
  | 'invalid-clock'
  | 'invalid-case-id'
  | 'duplicate-case-id'
  | 'pool-closed'
  | 'queue-full'
  | 'capacity-exhausted'
  | 'not-abandoned'
  | 'unknown-case'
  | 'invalid-records'
  | 'unreleased-records'
  | 'over-capacity'
  | 'invalid-percentile';

export class DeadlinePoolError extends Error {
  readonly code: DeadlinePoolErrorCode;

  constructor(code: DeadlinePoolErrorCode, message: string) {
    super(message);
    this.name = 'DeadlinePoolError';
    this.code = code;
    // Restoring the prototype keeps `instanceof` working when this package is
    // consumed from code compiled down to ES5, which is otherwise a confusing
    // failure: the catch block silently stops matching.
    Object.setPrototypeOf(this, DeadlinePoolError.prototype);
  }
}

/**
 * Numeric option validation lives here rather than inline so every refusal
 * reads the same way and no option quietly accepts NaN. NaN deserves its own
 * mention in the message: it arrives from arithmetic on an undefined config
 * value, and every comparison against it is false, so an unchecked NaN budget
 * produces a pool whose deadline never fires and whose report is clean.
 */
export function requirePositiveNumber(name: string, value: unknown, purpose: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new DeadlinePoolError(
      'invalid-options',
      `${name} must be a finite number greater than zero, and it was ${describe(value)}. ` +
        `${purpose} If this arrived as NaN, note that every comparison against NaN is false, ` +
        'so the deadline it controls would never fire and the run would report no timeouts at all.',
    );
  }
  return value;
}

export function requireNonNegativeNumber(name: string, value: unknown, purpose: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new DeadlinePoolError(
      'invalid-options',
      `${name} must be a finite number of zero or more, and it was ${describe(value)}. ${purpose}`,
    );
  }
  return value;
}

export function requirePositiveInteger(name: string, value: unknown, purpose: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new DeadlinePoolError(
      'invalid-options',
      `${name} must be an integer of one or more, and it was ${describe(value)}. ${purpose}`,
    );
  }
  return value;
}

export function requireNonNegativeInteger(name: string, value: unknown, purpose: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new DeadlinePoolError(
      'invalid-options',
      `${name} must be an integer of zero or more, and it was ${describe(value)}. ${purpose}`,
    );
  }
  return value;
}

export function describe(value: unknown): string {
  if (typeof value === 'number' && Number.isNaN(value)) return 'NaN';
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'object') return Object.prototype.toString.call(value);
  return String(value);
}
