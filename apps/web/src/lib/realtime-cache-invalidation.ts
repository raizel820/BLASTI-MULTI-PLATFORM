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
  // Queue lifecycle (agency + customer surfaces)
  'queue:created': ['/api/agency', '/api/queue', '/api/customer', '/api/stats'],
  'queue:updated': ['/api/agency', '/api/queue', '/api/customer', '/api/stats'],
  'queue:called': ['/api/agency', '/api/queue', '/api/customer', '/api/stats'],
  'queue:completed': ['/api/agency', '/api/queue', '/api/customer', '/api/stats'],
  'queue:no-show': ['/api/agency', '/api/queue', '/api/customer', '/api/stats'],
  'queue:cancelled': ['/api/agency', '/api/queue', '/api/customer', '/api/stats'],
  'queue:joined': ['/api/agency', '/api/queue', '/api/customer', '/api/stats'],
  'queue:walk-in': ['/api/agency', '/api/queue', '/api/customer', '/api/stats'],
  'queue:paused': ['/api/agency', '/api/queue', '/api/stats'],
  'queue:resumed': ['/api/agency', '/api/queue', '/api/stats'],
  'queue:position-changed': ['/api/agency', '/api/queue', '/api/customer'],
  'queue:settings-updated': ['/api/agency', '/api/queue', '/api/admin'],
  // Agency / staff metadata
  'agency:updated': ['/api/agencies', '/api/agency', '/api/stats'],
  'staff:updated': ['/api/agency', '/api/stats'],
  // Reservations (customer journeys + agency lists)
  'reservation:created': ['/api/reservations', '/api/customer', '/api/agency', '/api/stats'],
  'reservation:updated': ['/api/reservations', '/api/customer', '/api/agency', '/api/stats'],
  'reservation:cancelled': ['/api/reservations', '/api/customer', '/api/agency', '/api/stats'],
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
  // 0.8.10 — invalidate SYNCHRONOUSLY before page listeners refetch, eliminating
  // the race where a fast realtime handler read pre-invalidation bytes.
  const hard = event.startsWith('queue:')
    || event.startsWith('reservation:')
    || event.startsWith('notification:')
    || event.startsWith('agency:')
    || event.startsWith('staff:')
    || (IN_APP_PAYMENTS_ENABLED && event.startsWith('payment:'));
  apiClient.invalidatePrefixes(prefixes, { hard });
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('blasti:data-changed', { detail: { event, prefixes } }));
  }
}
