/**
 * PLAY-EDITION BUILD STUB — swapped in for `@/lib/payment-settle-watcher` by
 * next.config.ts when NEXT_PUBLIC_BLASTI_EDITION === 'play' (Google Play AAB).
 *
 * 0.6.171 — the settlement watcher is payment plumbing (background polling of
 * the checkout settlement endpoint + `blasti:payment-settled` routing). In the
 * Play edition no checkout can ever be created, so the watcher must not ship.
 */

export function isCheckoutLocallySettled(_checkoutId?: string | null): boolean {
  return false;
}

export function shouldSuppressPaymentResultRouting(_query: string): boolean {
  return false;
}

export function startSettleWatcher(
  _checkout: unknown,
  _opts?: { returnView?: string },
): void {
  /* play edition: no checkout to watch */
}
