/** Outcome of an operation whose failure the caller can predict. Exceptions are for bugs only. */
export type Result<T, E> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });

export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

/** Marks a branch the type checker proves impossible. Reaching it at run time is a bug. */
export const unreachable = (value: never): never => {
  // eslint-disable-next-line no-restricted-syntax -- reaching this line is a programming error, not a predictable failure
  throw new Error(`Unreachable value: ${JSON.stringify(value)}`);
};
