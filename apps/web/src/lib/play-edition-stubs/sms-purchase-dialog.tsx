'use client';

/**
 * PLAY-EDITION BUILD STUB — swapped in for
 * `@/components/customer/profile/sms-purchase-dialog` by next.config.ts when
 * NEXT_PUBLIC_BLASTI_EDITION === 'play' (Google Play AAB).
 *
 * 0.6.171 — the SMS purchase dialog is a payment flow end-to-end (gateway
 * checkout for the pack, or manual receipt upload to /api/sms/purchase).
 * Google Play forbids the flow; the stub removes the code from the bundle.
 * The customer's SMS wallet itself (balance display) stays — only purchasing
 * is excluded.
 */

import type { SmsPackId, SmsPurchaseDialogProps } from '@/components/customer/profile/sms-purchase-dialog';

export type { SmsPackId, SmsPurchaseDialogProps };

export function SmsPurchaseDialog(_props: SmsPurchaseDialogProps): null {
  return null;
}
