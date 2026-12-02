// How long to wait before reconnecting after `attempt` failures in a row. A
// Jetstream host that is down answers 503 to everyone at once; knocking every
// three seconds for hours is not how it comes back sooner.
export const MAX_BACKOFF_MS = 60_000

export const backoffDelay = (
  baseMs: number,
  attempt: number,
  random: () => number = Math.random,
): number => {
  const delay = Math.min(baseMs * 2 ** Math.min(attempt, 20), MAX_BACKOFF_MS)
  // Plus or minus a fifth, so that several clients do not knock in step. The
  // first retry stays as configured: an ordinary drop should cost nothing.
  if (attempt === 0) return delay
  return Math.min(Math.round(delay * (0.8 + random() * 0.4)), MAX_BACKOFF_MS)
}
