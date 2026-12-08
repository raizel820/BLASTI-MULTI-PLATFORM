/**
 * PLAY-EDITION BUILD STUB — swapped in for `@/lib/chargily-checkout` by
 * next.config.ts when NEXT_PUBLIC_BLASTI_EDITION === 'play' (Google Play AAB).
 *
 * 0.6.171 — GOOGLE PLAY POLICY COMPLIANCE, CODE-LEVEL EXCLUSION.
 * The REAL chargily-checkout module (gateway checkout creation, payment
 * settings fetch, pending-checkout persistence, deep-link plumbing) must not
 * merely be hidden behind disabled buttons — it must not exist in the Play
 * bundle at all. The alias redirects EVERY import of the real module to this
 * file, so the gateway integration code is never part of the bundle graph and
 * zero payment logic ships inside the AAB. Direct editions (website APK,
 * desktop, web) resolve the real module — this stub is dead code there.
 *
 * Interface-compatible with the real module (same named exports / shapes);
 * type-checking still runs against the real module via tsconfig paths.
 */

import { PAYMENTS_DISABLED_MESSAGE } from '@/lib/app-edition';

export const PENDING_CHECKOUT_KEY = 'blasti-pending-checkout';

export interface PendingCheckout {
  checkoutId: string;
  type: string;
  amount: number;
  createdAt: number;
  returnView?: string;
  checkoutUrl?: string;
}

export interface CreateCheckoutResponse {
  checkoutUrl: string;
  checkoutId: string;
  amount: number;
  currency: string;
  type: string;
  transactionId?: string;
  smsPurchaseId?: string;
  orderId?: string;
  quantity?: number;
  hardwareOrderIds?: string[];
}

export function setPendingCheckout(_p: PendingCheckout): void {
  /* play edition: no pending checkout can ever exist */
}

export function getPendingCheckout(): PendingCheckout | null {
  return null;
}

export function clearPendingCheckout(): void {
  /* nothing persisted in the play edition */
}

/** Never called from reachable UI — throws the policy-safe refusal anyway. */
export async function startChargilyCheckout(
  _payload: Record<string, unknown>,
  _opts?: { returnView?: string },
): Promise<CreateCheckoutResponse> {
  throw new Error(PAYMENTS_DISABLED_MESSAGE);
}

/** Play edition: no external payment page may ever be opened. */
export function openCheckoutUrl(_url: string): void {
  /* intentionally inert */
}

export interface PublicPaymentSettings {
  manualPaymentsEnabled?: boolean;
  gatewayEnabled?: boolean;
  [key: string]: unknown;
}

/** Play edition: payment settings are never fetched (no payment UI exists). */
export async function fetchPaymentSettings(): Promise<PublicPaymentSettings | null> {
  return null;
}
