'use client';

/**
 * 0.6.169 — SUBSCRIPTIONS REBUILD.
 *
 * The former 5,218-line monolith (page + payment dialog + hardware +
 * enterprise + FAQ + history all in one file) is replaced by the modular
 * `subscriptions/` directory. This file survives ONLY as a thin re-export so
 * the lazy import in src/app/page.tsx (`@/components/agency/agency-subscription`)
 * keeps resolving without touching the view map / route stubs.
 *
 * All endpoints, wire payloads, tx-funnel events and the payment-settled
 * refresh contract are unchanged — see subscriptions/index.tsx for the full
 * endpoint list.
 */
export { AgencySubscription } from './subscriptions';
