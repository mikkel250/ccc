export class RateLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RateLimitError";
  }
}

export class ServiceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ServiceError";
  }
}

/**
 * Every error class name that may be written to a log or a trace for a call
 * that carries private text: the language's own, the two abort names, the
 * Google SDK's and this repo's. The OpenAI and Anthropic SDK errors are named
 * `Error`. A name is text its thrower chose, so any other name is not shown.
 */
const KNOWN_ERROR_CLASSES: ReadonlySet<string> = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "EvalError",
  "URIError",
  "AggregateError",
  "AbortError",
  "TimeoutError",
  "ApiError",
  "RateLimitError",
  "ServiceError",
  "CliProviderError",
]);

/** Shown for an error whose class name is not on the list. */
export const OTHER_ERROR_CLASS = "other";

/**
 * The error's class name when it is on the fixed list, else `other`; for a
 * thrown value that is no Error, its `typeof`. The result is always one of a
 * fixed set of words, so nothing a provider wrote can ride along.
 */
export function knownErrorClass(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  let name: unknown;
  try {
    name = error.name;
  } catch {
    return OTHER_ERROR_CLASS;
  }
  return typeof name === "string" && KNOWN_ERROR_CLASSES.has(name) ? name : OTHER_ERROR_CLASS;
}
