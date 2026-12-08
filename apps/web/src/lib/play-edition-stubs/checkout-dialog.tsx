'use client';

/**
 * PLAY-EDITION BUILD STUB — swapped in for
 * `@/components/agency/subscriptions/checkout-dialog` by next.config.ts when
 * NEXT_PUBLIC_BLASTI_EDITION === 'play' (Google Play AAB).
 *
 * 0.6.171 — the checkout wizard is the ENTIRE payment flow (gateway Chargily
 * checkout + manual CCP/Bank receipt upload with FormData POST to
 * /api/agency/subscription/pay). Google Play Payments policy + the user
 * requirement demand the code be excluded from the AAB, not just hidden.
 * The stub renders nothing; subscriptions stay read-only on Play.
 */

import type { CheckoutDialogProps } from '@/components/agency/subscriptions/checkout-dialog';

export type { CheckoutDialogProps };

export function CheckoutDialog(_props: CheckoutDialogProps): null {
  return null;
}
