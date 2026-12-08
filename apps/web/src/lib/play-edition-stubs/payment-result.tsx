'use client';

/**
 * PLAY-EDITION BUILD STUB — swapped in for `@/components/shared/payment-result`
 * by next.config.ts when NEXT_PUBLIC_BLASTI_EDITION === 'play' (Google Play AAB).
 *
 * 0.6.171 — the payment result view polls the checkout settlement endpoint,
 * renders gateway payment outcomes and offers retry/verify CTAs. No payment
 * can ever start in the Play edition, so the view (and its polling of
 * /api/payment/checkout/:id) must not ship. page.tsx still lazy-imports the
 * module unconditionally, so the alias keeps the app compiling with an
 * inert component instead.
 */

export function PaymentResult(): null {
  return null;
}

export default PaymentResult;
