'use client';

/**
 * cache-1: realtime → cache invalidation bridge.
 *
 * Socket events used to only update `lastEvent` for page-level listeners,
 * which responded by REFETCHING entire dashboards. This bridge soft-
 * invalidates the affected GET-cache families instead: cached entries stay
 * servable for instant paints but are marked stale and revalidated in the
 * background with If-None-Match — only actually-changed endpoints return a
 * body, everything else answers 304 (~200 bytes). Combined with the ApiClient
 * cache this is what makes live updates land without any page refresh.
 */

import { IN_APP_PAYMENTS_ENABLED } from '@/lib/app-edition';
import { apiClient } from './api-client';

/** Event name → cache path prefixes to mark stale + revalidate. */
const EVENT_PREFIXES: Record<string, string[]> = {
  // Queue lifecycle (narrowed so queue ticks don't wipe unrelated agency
  // settings/profile/employees/branches caches on every call-next).
  'queue:created': ['/api/agency/queue', '/api/agency/stats', '/api/queue', '/api/customer/reservations', '/api/stats'],
  'queue:updated': ['/api/agency/queue', '/api/agency/stats', '/api/queue', '/api/customer/reservations', '/api/stats'],
  'queue:called': ['/api/agency/queue', '/api/agency/stats', '/api/queue', '/api/customer/reservations', '/api/stats'],
  'queue:completed': ['/api/agency/queue', '/api/agency/stats', '/api/queue', '/api/customer/reservations', '/api/stats'],
  'queue:no-show': ['/api/agency/queue', '/api/agency/stats', '/api/queue', '/api/customer/reservations', '/api/stats'],
  'queue:cancelled': ['/api/agency/queue', '/api/agency/stats', '/api/queue', '/api/customer/reservations', '/api/stats'],
  'queue:joined': ['/api/agency/queue', '/api/agency/stats', '/api/queue', '/api/customer/reservations', '/api/stats'],
  'queue:walk-in': ['/api/agency/queue', '/api/agency/stats', '/api/queue', '/api/customer/reservations', '/api/stats'],
  'queue:paused': ['/api/agency/queue', '/api/agency/stats', '/api/queue', '/api/stats'],
  'queue:resumed': ['/api/agency/queue', '/api/agency/stats', '/api/queue', '/api/stats'],
  'queue:position-changed': ['/api/agency/queue', '/api/queue', '/api/customer/reservations'],
  'queue:settings-updated': ['/api/agency/settings', '/api/agency/queue', '/api/queue', '/api/admin'],
  // Agency / staff metadata
  'agency:updated': ['/api/agencies', '/api/agency', '/api/stats'],
  'staff:updated': ['/api/agency/staff', '/api/agency/employees', '/api/agency/counters', '/api/stats'],
  // Reservations (customer journeys + agency lists)
  'reservation:created': ['/api/reservations', '/api/customer/reservations', '/api/agency/queue', '/api/agency/stats', '/api/stats'],
  'reservation:updated': ['/api/reservations', '/api/customer/reservations', '/api/agency/queue', '/api/agency/stats', '/api/stats'],
  'reservation:cancelled': ['/api/reservations', '/api/customer/reservations', '/api/agency/queue', '/api/agency/stats', '/api/stats'],
  // Notifications
  'notification:new': ['/api/notifications', '/api/admin/notifications'],
  'notification:turn-approaching': ['/api/notifications'],
  'notification:your-turn': ['/api/notifications'],
  // Payments (0.6.95 — instant subscription activation): excluded from the
  // Google Play edition (0.8.00) so no payment markers ship in the AAB.
  ...(IN_APP_PAYMENTS_ENABLED
    ? {
        'payment:completed': ['/api/agency', '/api/agency/subscription', '/api/stats', '/api/user', '/api/payment'],
        'payment:failed': ['/api/payment'],
      }
    : {}),
};

/** A full local/remote sync landed — everything may have changed. */
export function handleSyncDataApplied(): void {
  // 0.8.10 — synchronous invalidation (zero dynamic-import race before listeners refetch)
  apiClient.invalidateAll();
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('blasti:data-changed', { detail: { event: 'sync:data-applied', prefixes: ['/'] } }));
  }
}

/** Map one realtime event to its cache families. Unknown events are no-ops. */
export function handleRealtimeCacheEvent(event: string): void {
  const prefixes = EVENT_PREFIXES[event];
  if (!prefixes || prefixes.length === 0) return;
  // Soft-invalidate (Stale-While-Revalidate): keeps previous response
  // paintable in 0 ms on back-navigation while marking entries stale (ts=0)
  // and kicking throttled background revalidation (If-None-Match → 304).
  // Realtime-critical paths (/api/agency/queue, /api/agency/stats, etc.) are
  // already in ApiClient.isUncacheablePath() so they ALWAYS hit the network.
  apiClient.invalidatePrefixes(prefixes, { hard: false });
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('blasti:data-changed', { detail: { event, prefixes } }));
  }
}
