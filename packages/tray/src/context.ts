export type Context<T> = { run<R>(value: T, call: () => R): R; getStore(): T | undefined };

/** Without async context, only calls made before the first `await` of `call` see its value. */
export function createContext<T>(): Context<T> {
  let current: T | undefined;
  return {
    getStore: () => current,
    run(value, call) {
      const previous = current;
      current = value;
      try {
        return call();
      } finally {
        current = previous;
      }
    },
  };
}
