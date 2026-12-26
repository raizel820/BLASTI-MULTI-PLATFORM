// ─── loadtest/bypass — shared load-test traffic bypass token ─────────────────
//
// A single tiny module both the runner and the rate limiter can import
// WITHOUT creating a dependency cycle (rate-limit ← runner ← fixtures would
// loop through lib internals otherwise):
//
//   - runner.ts calls setLoadTestBypassToken(token) when a run starts and
//     setLoadTestBypassToken(null) when it ends.
//   - rate-limit.ts enforceRateLimit() checks the request's
//     x-blasti-loadtest header against the ACTIVE token — a load test against
//     the per-route buckets (login 10/15min, kiosk join 20/5min) would
//     otherwise measure the limiter, not the server.
//
// The token lives only in memory, only while an admin-triggered run is
// active, and is 128 bits of CSPRNG — not forgeable from outside.

let activeToken: string | null = null

/** Publish (or clear, with null) the active run's bypass token. */
export function setLoadTestBypassToken(token: string | null): void {
  activeToken = typeof token === 'string' && token.length > 0 ? token : null
}

/** True when the presented header value matches the ACTIVE run token. */
export function isLoadTestBypassToken(value: string | null | undefined): boolean {
  return !!activeToken && typeof value === 'string' && value.length > 0 && value === activeToken
}
