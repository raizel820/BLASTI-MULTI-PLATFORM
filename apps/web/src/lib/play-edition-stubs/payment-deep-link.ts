/**
 * PLAY-EDITION BUILD STUB — swapped in for `@/lib/payment-deep-link` by
 * next.config.ts when NEXT_PUBLIC_BLASTI_EDITION === 'play' (Google Play AAB).
 *
 * 0.6.171 — the blasti://payment/result deep-link router only exists to land
 * users back in the app after a hosted gateway payment. The Play edition
 * cannot start payments, so the router (and its URL parsing of gateway
 * return URLs) must not ship.
 */

export function routePaymentDeepLink(_rawUrl: string): boolean {
  return false;
}

export function initPaymentDeepLinkRouting(): () => void {
  return () => {
    /* play edition: no deep-link routing was ever installed */
  };
}
