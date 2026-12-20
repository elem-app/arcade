import { setTimeout as delay } from "node:timers/promises";
import { onTestFailed, onTestFinished } from "vitest";

type Match<T> = { position: number; value: T };
type Listener<T> = {
  matches: (value: T) => boolean;
  label: string;
  resolve: (entry: Match<T>) => void;
  reject: (error: unknown) => void;
};

/** Fixture-local history. A mark excludes earlier calls even when the next call repeats the same value. */
export function recorder<T>(restore?: () => void) {
  const values: T[] = [];
  const pending = new Set<Listener<T>>();
  let closed = false;

  function record(value: T) {
    if (closed) return;
    const position = values.push(value);
    for (const listener of pending) {
      try {
        if (!listener.matches(value)) continue;
        listener.resolve({ position, value });
      } catch (error) {
        listener.reject(error);
      }
      pending.delete(listener);
    }
  }

  function after(
    position: number,
    matches: (value: T) => boolean,
    label: string,
  ) {
    return new Promise<Match<T>>((resolve, reject) => {
      if (closed) throw new Error("Closed while awaiting " + label);
      for (let i = position; i < values.length; i++) {
        const value = values[i]!;
        if (matches(value)) return resolve({ position: i + 1, value });
      }
      pending.add({ matches, label, resolve, reject });
    });
  }

  /** Observe the source before reading so a write racing an asynchronous read is never lost. */
  async function until(check: () => boolean | Promise<boolean>, label: string) {
    for (;;) {
      const position = values.length;
      if (await check()) return;
      await after(position, () => true, label);
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    restore?.();
    for (const listener of pending)
      listener.reject(new Error("Closed while awaiting " + listener.label));
    pending.clear();
    values.length = 0;
  }

  onTestFailed(() => {
    if (pending.size)
      console.error(
        "Pending observations",
        [...pending].map((item) => item.label),
        "after",
        values.length,
        "entries. Last observation",
        values.at(-1),
      );
  });
  onTestFinished(close);
  return { values, record, mark: () => values.length, after, until, close };
}

/** Read-only ownership counters have no notification API. Only use for isolated retention assertions. */
export async function untilOwnership(
  read: () => number,
  expected: number | "positive",
  label: string,
) {
  let last = read();
  const satisfied = () =>
    expected === "positive" ? last > 0 : last === expected;
  if (satisfied()) return;
  const controller = new AbortController();
  onTestFinished(() => controller.abort());
  onTestFailed(() => {
    if (!controller.signal.aborted)
      console.error("Pending ownership check", label, { expected, last });
  });
  try {
    for (let ms = 1; !satisfied(); ms = Math.min(16, ms * 2)) {
      await delay(ms, undefined, { signal: controller.signal });
      last = read();
    }
  } finally {
    controller.abort();
  }
}

/** Callbacks can keep pushing directly into the array the test asserts against. */
export class CallLog<T> extends Array<T> {
  static get [Symbol.species]() {
    return Array;
  }
  readonly #entries = recorder<void>();

  override push(...items: T[]) {
    const length = super.push(...items);
    this.#entries.record();
    return length;
  }

  async reached(count: number) {
    await this.#entries.until(() => this.length >= count, "call " + count);
    if (this.length !== count)
      throw new Error(`Expected ${count} calls, received ${this.length}`);
  }

  until(check: () => boolean | Promise<boolean>, label: string) {
    return this.#entries.until(check, label);
  }
}

/** Signal entry without awaiting the mock's return, which may be deliberately held. */
export function trackCalls<T extends (...args: never[]) => unknown>(mock: T) {
  const calls = new CallLog<void>();
  return Object.assign(
    new Proxy(mock, {
      apply(target, receiver, args) {
        calls.push(undefined);
        return Reflect.apply(target, receiver, args);
      },
    }),
    { reached: (count: number) => calls.reached(count) },
  );
}
