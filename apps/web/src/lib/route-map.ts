import type { ViewName } from '@/store/use-app-store';

/**
 * Mapping from Zustand view names to URL paths.
 * Used to sync the browser URL with the SPA navigation state.
 */
export const viewToUrl: Record<ViewName, string> = {
  'landing': '/',
  'login': '/auth/login',
  'register': '/auth/register',
  'customer-home': '/customer',
  'customer-queue': '/customer/queue',
  'customer-history': '/customer/history',
  'customer-notifications': '/customer/notifications',
  'customer-profile': '/customer/profile',
  'customer-favorites': '/customer/favorites',
  // Task 86: dedicated full-screen customer search.
  'customer-search': '/customer/search',
  // 0.6.128: dedicated reservation page (service list → reserve now / more settings).
  'customer-reservation': '/customer/reservation',
  'customer-settings': '/customer/settings',
  'customer-agency-profile': '/customer/agency-profile',
  'customer-branch-profile': '/customer/branch-profile',
  // 'customer-sms-wallet' removed (UI audit R-6 — dead view, no render case;
  // the ViewName union and the store hash map dropped it, this stale URL
  // entry failed the Record<ViewName,string> typecheck).
  // Task 54-d: personal "My Analytics" module (doc-2 §38-44).
  'customer-analytics': '/customer/analytics',
  'customer-support': '/customer/support',
  // Chargily (EDAHABIA / CIB) hosted-checkout return view — role-agnostic and
  // self-guarding, so it deliberately takes no role prefix.
  'payment-result': '/payment/result',
  'agency-dashboard': '/agency',
  'agency-settings': '/agency/settings',
  'agency-employees': '/agency/employees',
  'agency-profile': '/agency/profile',
  'agency-reviews': '/agency/reviews',
  'agency-subscription': '/agency/subscription',
  'agency-branches': '/agency/branches',
  // Task 42-e: dedicated Analytics & Statistics section. While wiring the new
  // view, this legacy map was also completed to be exhaustive over ViewName
  // (it previously missed 9 views and failed the Record<ViewName,string>
  // typecheck). LIVE via payment-result.tsx (viewToUrl + getAllowedRolesForView);
  // the app-store hash map (#/…) is the one used for day-to-day URL sync.
  'agency-analytics': '/agency/analytics',
  'agency-support': '/agency/support',
  // 0.7.17 — internal agency chat
  'agency-chat': '/agency/chat',
  'agency-devices': '/agency/devices',
  'agency-fullscreen': '/agency/fullscreen',
  'agency-fullscreen-history': '/agency/fullscreen/history',
  'admin-dashboard': '/admin',
  'admin-transactions': '/admin/transactions',
  // Task 5 (0.6.53): Billing Manager — merged transactions/invoices/legal view.
  // Role guard inherited from the `admin-` prefix branch in
  // getAllowedRolesForView (SUPER_ADMIN only).
  'admin-billing-manager': '/admin/billing',
  // Billing 0.6.53 — public verify landing (hash-only, no filesystem route).
  'invoice-verify': '/invoice/verify',
  // 0.6.142 — branch profiles view was missing from this Record (pre-existing
  // type hole surfaced by the category-landing addition).
  'agency-branches-profile': '/agency/branches-profile',
  // 0.6.148 — public category landing pages (hash-only view, no filesystem
  // route): the slug rides the hash tail (#/category/lawyers).
  'category-landing': '/category',
  // Public legal pages — 0.7.03: REAL filesystem routes exist now
  // (/legal/privacy, /legal/terms, /legal/delete-account — no # fragment).
  // This URL map records the canonical path for the view; the doc kind
  // rides the route segment when navigated from the filesystem.
  'public-legal': '/legal/privacy',
  // 0.6.159 — modern design showcase page (hash-only view, reached ONLY
  // through the home header's Explore dropdown).
  'landing-new': '/landing-new',
  // Legacy alias of the classic home page (old bookmarks keep working).
  'landing-classic': '/landing-classic',
  // Task 5-a: Agencies Management group. The role guard for all three is
  // inherited from the `admin-` prefix branch in getAllowedRolesForView
  // (SUPER_ADMIN only), same as every other admin view.
  'admin-agencies-management': '/admin/agencies-management',
  'admin-agencies': '/admin/agencies',
  'admin-services-management': '/admin/services-management',
  'admin-category-manager': '/admin/category-manager',
  'admin-category-language': '/admin/category-language',
  // 0.6.61 — AI Translation Agent console (was in ViewName but missing here —
  // failed the exhaustive Record<ViewName,string> typecheck).
  'admin-translation-agent': '/admin/translation-agent',
  // 0.6.152 — AI Services Manager (Agencies Management group).
  'admin-ai-services-manager': '/admin/ai-services-manager',
  // 0.6.157 — Posters Manager (AI poster service console). Role guard
  // inherited from the `admin-` prefix branch in getAllowedRolesForView
  // (SUPER_ADMIN only).
  'admin-posters-manager': '/admin/posters-manager',
  // Legal & Agreements — SUPER_ADMIN console (documents + consent ledger).
  // Role guard inherited from the `admin-` prefix branch in
  // getAllowedRolesForView (SUPER_ADMIN only).
  'admin-legal': '/admin/legal',
  'admin-audit': '/admin/audit',
  'admin-users': '/admin/users',
  'admin-analytics': '/admin/analytics',
  'admin-settings': '/admin/settings',
  // Platform Settings split (Task 5): one URL per former section of the
  // admin-settings long-scroll page. Role guard is inherited from the
  // `admin-` prefix branch in getAllowedRolesForView (SUPER_ADMIN only).
  'admin-settings-vps': '/admin/settings/vps',
  'admin-settings-providers': '/admin/settings/providers',
  'admin-settings-maps': '/admin/settings/maps',
  'admin-settings-payments': '/admin/settings/payments',
  'admin-settings-security': '/admin/settings/security',
  // 0.6.164 — Fraud Guard settings.
  'admin-settings-fraud': '/admin/settings/fraud',
  'admin-settings-faq': '/admin/settings/faq',
  'admin-settings-config': '/admin/settings/config',
  // 0.6.156 — Environment Manager. Role guard inherited from the `admin-`
  'admin-settings-env': '/admin/settings/environment',
  'admin-settings-financial': '/admin/settings/financial',
  'admin-monitoring': '/admin/monitoring',
  // r21-6 — unified Payment Center. Role guard inherited from the `admin-`
  // prefix branch in getAllowedRolesForView (SUPER_ADMIN only).
  'admin-payment-settings': '/admin/payment-settings',
  'admin-tickets': '/admin/tickets',
  // Task 2-b: dedicated super-admin Maps & Location view. The role guard is
  // inherited from the `admin-` prefix branch in getAllowedRolesForView below
  // (same pattern as every other admin view → SUPER_ADMIN only).
  'admin-maps': '/admin/maps',
  'admin-subscription-plans': '/admin/subscription-plans',
  'admin-app-settings': '/admin/app-settings',
  'admin-hardware': '/admin/hardware',
  'admin-hardware-requests': '/admin/hardware-requests',
  'admin-enterprise-requests': '/admin/enterprise-requests',
  // Database Manager — SUPER_ADMIN PostgreSQL console. The role guard is
  // inherited from the `admin-` prefix branch in getAllowedRolesForView
  // (SUPER_ADMIN only), same as every other admin view.
  'admin-db': '/admin/db',
  // Task 2: Storage Manager — SUPER_ADMIN on-disk file store console.
  // Role guard is inherited from the `admin-` prefix branch in
  // getAllowedRolesForView (SUPER_ADMIN only), same as admin-db.
  'admin-storage': '/admin/storage',
  // Task 2: Backups Manager — same SUPER_ADMIN guard as admin-db/storage.
  // (Was missing from this Record while present in ViewName — a silent type
  // hole hidden by ignoreBuildErrors.)
  'admin-backups': '/admin/backups',
  // logs-2 (0.6.19): Logs Manager — realtime log analysis console, same
  // SUPER_ADMIN guard as every other admin view (admin- prefix branch).
  'admin-logs-manager': '/admin/logs-manager',
  'kiosk': '/kiosk',
};

/**
 * Mapping from URL paths to Zustand view names.
 * Reverse of viewToUrl — used to determine the current view from the browser URL.
 */
export const urlToView: Record<string, ViewName> = Object.fromEntries(
  Object.entries(viewToUrl).map(([view, url]) => [url, view as ViewName])
) as Record<string, ViewName>;

/**
 * Get the URL path for a given view name.
 * Falls back to '/' if the view is not found.
 */
export function getUrlForView(view: ViewName): string {
  return viewToUrl[view] || '/';
}

/**
 * Get the view name for a given URL path.
 * Falls back to 'landing' if the URL is not recognized.
 */
export function getViewForUrl(pathname: string): ViewName {
  return urlToView[pathname] || 'landing';
}

/**
 * Determine which roles are allowed to access a given view.
 * Used by route pages for auth/role guards.
 */
export function getAllowedRolesForView(view: ViewName): Array<'CUSTOMER' | 'AGENCY_STAFF' | 'AGENCY_OWNER' | 'SUPER_ADMIN'> {
  if (view === 'landing' || view === 'login' || view === 'register'
    // 0.6.148 — public category landings are anonymous-first, like invoice-verify.
    || view === 'category-landing'
    // Public legal pages — anonymous-first, like category-landing.
    || view === 'public-legal'
    // 0.6.159 — modern design showcase page (public, like the home page).
    || view === 'landing-new'
    // Legacy alias of the classic home page.
    || view === 'landing-classic') {
    return []; // No auth required
  }
  if (view.startsWith('customer-')) {
    return ['CUSTOMER'];
  }
  if (view.startsWith('agency-')) {
    return ['AGENCY_STAFF', 'AGENCY_OWNER'];
  }
  if (view.startsWith('admin-')) {
    return ['SUPER_ADMIN'];
  }
  return [];
}
