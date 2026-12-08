'use client';

/**
 * PLAY-EDITION BUILD STUB — swapped in for
 * `@/components/shared/checkout/payment-methods` by next.config.ts when
 * NEXT_PUBLIC_BLASTI_EDITION === 'play' (Google Play AAB).
 *
 * 0.6.171 — PaymentMethodStep renders the gateway cards (EDAHABIA/CIB via
 * Chargily) AND the manual methods (CCP / BANK_TRANSFER / ELECTRONIC /
 * BARIDIMOB with copy-to-clipboard + receipt upload). All of it is payment
 * UI that must not exist in the Play bundle. Interface-compatible no-ops.
 */

import type {
  GatewayMethod,
  ManualMethod,
  PaymentMethodStepProps,
  SelectedMethod,
  TranslateFn,
} from '@/components/shared/checkout/payment-methods';

export type { GatewayMethod, ManualMethod, PaymentMethodStepProps, SelectedMethod, TranslateFn };

export function ManualMethodDetails(_props: Record<string, unknown>): null {
  return null;
}

export function GatewayMethodCard(_props: Record<string, unknown>): null {
  return null;
}

export function ManualMethodCard(_props: Record<string, unknown>): null {
  return null;
}

export function PaymentMethodStep(_props: PaymentMethodStepProps): null {
  return null;
}

export function MethodsLoadingSkeleton(): null {
  return null;
}
