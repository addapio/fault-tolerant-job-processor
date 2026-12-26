export interface JobRuntime {
  now: () => number;
  random: () => number;
  leaseDurationMs: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
}

export const defaultJobRuntime: JobRuntime = {
  now: Date.now,
  random: Math.random,
  leaseDurationMs: 30_000,
  retryBaseDelayMs: 1_000,
  retryMaxDelayMs: 60_000,
};

export function retryDelayMs(attemptCount: number, runtime: JobRuntime): number {
  if (!Number.isInteger(attemptCount) || attemptCount < 1) {
    throw new RangeError("attemptCount must be a positive integer");
  }

  const randomValue = runtime.random();
  if (!Number.isFinite(randomValue) || randomValue < 0 || randomValue >= 1) {
    throw new RangeError("random must return a value in the range [0, 1)");
  }

  const maxExponent = Math.max(
    0,
    Math.ceil(Math.log2(runtime.retryMaxDelayMs / runtime.retryBaseDelayMs)),
  );
  const exponent = Math.min(attemptCount - 1, maxExponent);
  const delayCeiling = Math.min(
    runtime.retryMaxDelayMs,
    runtime.retryBaseDelayMs * 2 ** exponent,
  );

  return Math.floor(randomValue * delayCeiling);
}
