/**
 * Freeing state that a composed component holds for a JavaScript object, under a `u32` handle, when
 * the object is garbage collected.
 */

/** Frees the handles of garbage-collected objects, on engines with `FinalizationRegistry`. */
export class HandleRegistry {
  readonly #free: (handle: number) => void;
  /** Created with the first tracked object; stays `null` on engines without the class. */
  #registry: FinalizationRegistry<number> | null = null;

  /** @param free - The component's function that frees a handle. */
  constructor(free: (handle: number) => void) {
    this.#free = free;
  }

  /**
   * Free `handle` when `owner` is garbage collected.
   *
   * @param owner - The object that uses the handle.
   * @param handle - The handle.
   * @param token - What to pass to `untrack`; `owner` itself by default.
   */
  track(owner: object, handle: number, token: object = owner): void {
    if (this.#registry === null && typeof FinalizationRegistry === "function") {
      const free = this.#free;
      this.#registry = new FinalizationRegistry<number>((held) => free(held));
    }
    this.#registry?.register(owner, handle, token);
  }

  /**
   * Stop tracking a handle, because it was freed or replaced.
   *
   * @param token - The token given to `track`.
   */
  untrack(token: object): void {
    this.#registry?.unregister(token);
  }
}
