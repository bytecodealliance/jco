/**
 * A promise together with the functions that settle it.
 *
 * Every promise that something else settles later is created here, so the way it's created can
 * change in one place.
 */
export class Deferred<T> {
  readonly promise: Promise<T>;
  private resolveFn: (value: T) => void = noop;
  private rejectFn: (reason: unknown) => void = noop;

  constructor() {
    this.promise = new Promise<T>((resolve, reject) => {
      this.resolveFn = resolve;
      this.rejectFn = reject;
    });
  }

  /**
   * Fulfil the promise.
   *
   * @param value - The fulfilment value.
   */
  resolve(value: T): void {
    this.resolveFn(value);
  }

  /**
   * Reject the promise.
   *
   * @param reason - The rejection reason; any value, as for `Promise` rejections.
   */
  reject(reason: unknown): void {
    this.rejectFn(reason);
  }
}

/** Placeholder until the executor runs, which is synchronous. */
function noop(): void {}
