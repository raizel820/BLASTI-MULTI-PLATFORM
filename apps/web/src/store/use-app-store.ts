import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import type { Language } from '@/i18n';
import { isRTL } from '@/i18n';
import { apiFetch } from '@/lib/api-fetch';
import { ApiClient } from '@/lib/api-client';
// Native shells (Capacitor mobile / Electron desktop) must boot straight into
// their dedicated login screen — never the marketing landing page. detectPlatform
// is SSR-safe (returns isNative:false on the server) and dependency-free.
import { detectPlatform } from '@/lib/platform';

/**
 * The FIRST view the app should show. Native shells (the Android/iOS APK and
 * the Windows desktop exe) skip the marketing landing page entirely — their
 * first screen is the dedicated sign-in (MobileLoginForm / DesktopAgencyLogin
 * per the ViewRouter). This is computed synchronously at store creation, i.e.
 * BEFORE any effect runs, so no interleaving of rehydration/hash handling can
 * ever flash the landing page inside the mobile app.
 */
// 0.8.30 PERF: Debounced localStorage adapter so setView() clicks never block
// the main UI frame on synchronous JSON.stringify + localStorage.setItem.
// Flushes immediately on pagehide/beforeunload and on removeItem (logout).
const debouncedPersistStorage = createJSONStorage(() => {
  let pendingKey: string | null = null;
  let pendingValue: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let flushWired = false;
  const flushNow = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (pendingKey !== null && pendingValue !== null) {
      try { window.localStorage.setItem(pendingKey, pendingValue); } catch { /* quota */ }
      pendingKey = null;
      pendingValue = null;
    }
  };
  const wireFlush = () => {
    if (flushWired || typeof window === 'undefined') return;
    flushWired = true;
    window.addEventListener('pagehide', flushNow);
    window.addEventListener('beforeunload', flushNow);
  };
  return {
    getItem: (name: string) => {
      if (typeof window === 'undefined') return null;
      if (pendingKey === name && pendingValue !== null) return pendingValue;
      try { return window.localStorage.getItem(name); } catch { return null; }
    },
    setItem: (name: string, value: string) => {
      if (typeof window === 'undefined') return;
      wireFlush();
      pendingKey = name;
      pendingValue = value;
      if (timer) clearTimeout(timer);
      timer = setTimeout(flushNow, 500);
    },
    removeItem: (name: string) => {
      if (typeof window === 'undefined') return;
      if (pendingKey === name) {
        if (timer) { clearTimeout(timer); timer = null; }
        pendingKey = null;
        pendingValue = null;
      }
      try { window.localStorage.removeItem(name); } catch { /* ignore */ }
    },
  };
});

// Bounded multi-step back-navigation stack (max 12 views) so goBack() steps
// cleanly through visited pages instead of dropping history after 1 step.
const MAX_VIEW_HISTORY = 12;
const _viewHistory: ViewName[] = [];

function initialViewForShell(): ViewName {
  if (typeof window === 'undefined') return 'landing';
  try {
    return detectPlatform().isNative ? 'login' : 'landing';
  } catch {
    return 'landing';
  }
}

/** True when running inside the Capacitor mobile shell or the Electron desktop app. */
function isNativeShell(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return detectPlatform().isNative;
  } catch {
    return false;
  }
}

/**
 * 0.6.145 — HARD WEBAPP-HOMEPAGE BAN for native shells (user request:
 * "make the webapp homepage forbidden for desktop app and mobile app" — the
 * APK/desktop exe still flashed the marketing landing page occasionally).
 *
 * EVERY runtime path that can select the landing view in a native shell is
 * funneled through this guard — setView(), goBack(), sanitizeViewName's
 * invalid-view fallback, the logout reset and the persist migrate fallback —
 * so the marketing homepage becomes UNREACHABLE inside the mobile app and
 * the desktop app no matter which code path (hashchange to '#/', stale
 * persisted view, invalid view name) tries to select it. 'landing' resolves
 * to the shell's dedicated sign-in screen instead. Plain web is untouched.
 */
function forbidLandingInNative(view: ViewName): ViewName {
  if (view !== 'landing' || !isNativeShell()) return view;
  return 'login';
}
// Task 33-E — fresh auth must re-enable everything the revocation guards
// locked (authz flag + sync engine). authz-state is dependency-free (no
// cycles); sync.ts does not statically import this store (dynamic import only).
import { clearRevoked } from '@/lib/authz-state';
import { syncEngine } from '@/db/sync';
// Task 2-b (sub-task 1/3) — remember-me persistence policy + the single home
// for every renderer token surface. auth-storage never imports this store
// (it reads/writes raw localStorage JSON), so the dependency stays one-way.
import {
  isSessionEphemeral,
  storeSessionToken,
  purgeAuthState,
} from '@/lib/auth-storage';
// r21-8 (counter control) — fire-and-forget release of any counter the
// logged-in user still CONTROLS, sent before logout destroys the session
// token. Reads the persisted surfaces directly (this closure has no `get`),
// keepalive:true so it survives the reload logout() performs.
import { fireReleaseMine, readPersistedSessionToken } from '@/lib/counter-release';

/**
 * Task 2-b — DESKTOP remember-me gate for the persisted store.
 *
 * In Electron, a login WITHOUT "Remember me" must leave NOTHING durable
 * behind: the persisted zustand JSON is written on every state change, so
 * partialize drops the auth fields while the session is ephemeral (the
 * in-memory state is untouched — only what survives a restart is gated).
 * Web browsers keep the historic always-persist behavior.
 */
function shouldOmitPersistedAuth(): boolean {
  if (typeof window === 'undefined') return false;
  const isElectron = !!(window as any).electronAPI || navigator.userAgent.includes('Electron');
  if (!isElectron) return false;
  try {
    return isSessionEphemeral();
  } catch {
    return false;
  }
}

export type UserRole = 'CUSTOMER' | 'AGENCY_STAFF' | 'AGENCY_OWNER' | 'SUPER_ADMIN';
export type ViewName =
  | 'landing'
  | 'login'
  | 'register'
  | 'customer-home'
  | 'customer-queue'
  | 'customer-history'
  | 'customer-notifications'
  | 'customer-profile'
  | 'customer-favorites'
  | 'customer-settings'
  | 'customer-agency-profile'
  | 'customer-branch-profile'
  | 'customer-search'
  // 0.6.128 — dedicated customer reservation page (service list →
  // reservation-now / more-settings with pinned date+time). Opened from the
  // redesigned research-card "Reserve now" button.
  | 'customer-reservation'
  // 'customer-sms-wallet' removed (UI audit R-6): the view existed in the union
  // and URL maps but had NO render case — a dead link. The wallet lives in the
  // profile surface; re-add as a real view when it gets a dedicated screen.
  | 'customer-analytics'
  | 'customer-support'
  // Chargily (EDAHABIA / CIB) payment result — full-screen, role-agnostic,
  // self-handles the logged-out case (generic result + login CTA).
  | 'payment-result'
  // Billing 0.6.53 — public invoice/receipt QR verification landing
  // (the QR on every invoice encodes #/invoice/verify/<token>). Public,
  // role-agnostic: anonymous camera scans must be able to verify.
  | 'invoice-verify'
  // 0.6.148 — public per-category marketing landing pages
  // (#/category/<slug> → doctors / clinics / lawyers / barbers / banks).
  // Public + role-agnostic like invoice-verify: SEO links and shared URLs
  // must open for anonymous visitors.
  | 'category-landing'
  // Public legal pages (#/legal/privacy, #/legal/terms and the unlisted
  // #/legal/delete-account) — the dedicated, anonymous-accessible Privacy
  // Policy and User Agreements pages reached from the home page's legal
  // section + footer, plus the account-deletion instructions page whose
  // link is shared from the admin Legal & Agreements console only. Public +
  // role-agnostic like category-landing; the kind rides the hash tail.
  | 'public-legal'
  // 0.6.159 — the modern design showcase page. The home page is the CLASSIC
  // homepage ('landing' renders it); this page is reached ONLY through the
  // home header's Explore dropdown. Public like 'landing'.
  | 'landing-new'
  // Legacy alias of the classic home page (old bookmarks of
  // #/landing-classic keep working — it renders the same component).
  | 'landing-classic'
  | 'agency-dashboard'
  | 'agency-settings'
  | 'agency-employees'
  | 'agency-profile'
  | 'agency-reviews'
  | 'agency-subscription'
  | 'agency-branches'
  // 0.6.142 — dedicated BRANCHES PROFILE page (rebuilt from scratch): one
  // profile card per branch with its own agency code (subCode) + QR code and
  // a full print/share/copy workflow. The CRUD manager stays 'agency-branches'.
  | 'agency-branches-profile'
  | 'agency-devices'
  | 'agency-analytics'
  | 'agency-support'
  // 0.7.17 — internal agency chat (staff ↔ staff messaging; plan-gated at the
  // API level, section-level available to every agency role).
  | 'agency-chat'
  | 'admin-dashboard'
  | 'admin-transactions'
  // Task 5 (0.6.53): Billing Manager — merged transactions + invoices + legal
  // info view that replaces the old transactions page in the sidebar group.
  // 'admin-transactions' stays valid (legacy view for stale hashes).
  | 'admin-billing-manager'
  // Task 5-a: "Agencies Management" sidebar group — a hub view + the
  // agencies/services subsections + the two new category pages.
  | 'admin-agencies-management'
  | 'admin-agencies'
  | 'admin-services-management'
  | 'admin-category-manager'
  | 'admin-category-language'
  | 'admin-translation-agent'
  // 0.6.152 — AI Services Manager: register/test AI provider API keys
  // (ZAI GLM / Gemini / Claude / DeepSeek / ChatGPT) + bind every AI-consuming
  // service to a default (key+model) with a fallback chain. Same group as the
  // translation agent console.
  | 'admin-ai-services-manager'
  // 0.6.157 — Posters Manager: AI poster service console (template catalog,
  // preset prompts, service settings, usage stats). Dedicated top-level
  // manager, same level as the AI Services Manager.
  | 'admin-posters-manager'
  // Legal & Agreements — SUPER_ADMIN trilingual legal-document console
  // (read/edit-publish/download/rollback) + consent ledger. Sidebar entry
  // next to admin-audit; deep-links from /admin/legal.
  | 'admin-legal'
  | 'admin-audit'
  | 'admin-users'
  | 'admin-analytics'
  | 'admin-tickets'
  | 'admin-settings'
  // Platform Settings split (Task 5): the old monolithic admin-settings page
  // became a General/Overview hub; each former section is now its own view,
  // grouped in the sidebar under '__platform_settings_group__'.
  | 'admin-settings-vps'
  | 'admin-settings-providers'
  | 'admin-settings-maps'
  | 'admin-settings-payments'
  | 'admin-settings-security'
  // 0.6.164 — Fraud Guard (Platform Settings, SUPER_ADMIN only).
  | 'admin-settings-fraud'
  | 'admin-settings-faq'
  | 'admin-settings-config'
  // 0.6.156 — Environment Manager (Platform Settings, SUPER_ADMIN only).
  | 'admin-settings-env'
  | 'admin-settings-financial'
  // r21-6 — unified Payment Center (replaces the retired
  // admin-settings-payments / admin-settings-financial pair in the sidebar;
  // the old views stay wired as harmless dead routes for stale hashes).
  | 'admin-payment-settings'
  // Task 2-b: dedicated super-admin Maps & Location page (standalone wrapper
  // around AdminMapsSettings, which is also embedded in admin-settings).
  | 'admin-maps'
  | 'admin-subscription-plans'
  | 'admin-app-settings'
  | 'admin-hardware'
  | 'admin-hardware-requests'
  | 'admin-enterprise-requests'
  // Database Manager — SUPER_ADMIN PostgreSQL console (sidebar section:
  // browse every table, row-level actions, maintenance).
  | 'admin-db'
  // Storage Manager — SUPER_ADMIN on-disk file store console (Task 2):
  // disk usage, per-category breakdown, drill-down browser, orphan cleanup.
  // Lives in the '__data_storage_group__' sidebar group next to admin-db.
  | 'admin-storage'
  // Logs Manager — SUPER_ADMIN realtime log analysis console (logs-2/0.6.19):
  // error fingerprint index with severity, daily per-platform JSON aggregates
  // and the raw per-UID/platform vault browser. Moved OUT of the Storage
  // Manager into its own page in the '__data_storage_group__' group.
  | 'admin-logs-manager'
  // Backup Manager — SUPER_ADMIN snapshots / auto-backups / external targets
  // (download, restore, migrate to S3/R2/Azure/D1/external Postgres).
  // Lives in the '__data_storage_group__' sidebar group next to admin-db.
  | 'admin-backups'
  | 'admin-monitoring'
  | 'kiosk'
  | 'agency-fullscreen'
  | 'agency-fullscreen-history';

interface UserState {
  id: string;
  username: string;
  fullName: string;
  role: UserRole;
  language: Language;
  avatarUrl?: string;
  agencyId?: string;
  agencyName?: string;
  agencyNameAr?: string;
  agencyNameFr?: string;
  phoneNumber?: string;
  email?: string;
  freeSmsCount?: number;
  createdAt?: string;
  /** UID-0.6.14 — immutable account identifier ({TYPE}-{WILAYA}-{SEQ}). */
  uid?: string | null;
}

// ─── Task 37-e: agency authority cache ──────────────────────────────────────
// Mirrors GET /api/agency/my-authority (Task 37-c backend contract). Cached in
// the store so the sidebar, page guards and dashboards share ONE fetch per
// session. Deliberately NOT persisted (partialize excludes it) — a stale
// authority across reloads/accounts would be a security smell; the hook
// refetches when the cache is empty.
export type AgencyAuthorityRole = 'OWNER' | 'MANAGER' | 'STAFF' | null;

export interface AgencyAuthorityState {
  isOwner: boolean;
  role: AgencyAuthorityRole;
  staffId: string | null;
  permissions: Record<string, boolean>;
  /** Date.now() when the cache was (re)filled — lets the hook expire stale entries. */
  loadedAt: number;
}

interface AppState {
  // Auth
  user: UserState | null;
  isAuthenticated: boolean;
  sessionToken: string;

  // Task 37-e: cached agency authority (session-scoped, not persisted)
  agencyAuthority: AgencyAuthorityState | null;

  // Navigation
  currentView: ViewName;
  previousView: ViewName | null;

  // UI
  sidebarOpen: boolean;

  // QR Code deep link
  pendingAgencyCode: string | null;

  // Onboarding
  onboarded: boolean;

  // Task 80 — biometric quick-unlock. Enabled per-account in Settings
  // (Security group). The credential itself lives ONLY in the device
  // keystore (native-bridge setBiometricCredentials) — the store keeps just
  // the flag + which username the stored credential belongs to, so the
  // login screen can offer "Sign in with biometrics".
  biometricLoginEnabled: boolean;
  biometricUsername: string | null;

  // Task 81 — "ask for biometrics every time the app opens". When true AND
  // the account is active (a session exists), the BiometricAppLock gate
  // challenges biometrics on every app launch and every return from the
  // background, before the UI can be used.
  biometricOnAppOpen: boolean;

  // Task 81 — remember-me session policy. When the customer signs in with
  // "Remember me" checked, the session is refreshed while the app is being
  // used (session-keeper → POST /api/auth/refresh) but HARD-EXPIRES 3 days
  // after login: after that the customer must re-authenticate with
  // username/password — or biometrics when enrolled.
  rememberSession: boolean;
  sessionStartedAt: number | null;
  lastSessionRefreshAt: number;

  // Task 81 — customer-facing agency profile (session-scoped, NOT persisted).
  agencyProfileId: string | null;

  // Task 83 — customer-facing BRANCH profile (session-scoped, NOT persisted).
  branchProfileId: string | null;

  // 0.6.128 — dedicated reservation page target (session-scoped, NOT
  // persisted): the agency whose queue the customer is joining, plus the
  // optional branch context (services/reservations are agency-level, so a
  // branch card books the parent agency's queue — the page shows the branch
  // name so the customer knows where they are going).
  reservationAgencyId: string | null;
  reservationBranchName: string | null;

  // Actions
  setUser: (user: UserState | null) => void;
  /**
   * Task 2-b (sub-tasks 3+4) — `opts.rememberMe` (desktop only) is forwarded
   * to the Electron main process with cloud-sync:set-auth so blasti-auth.json
   * is persisted ONLY for remember-me logins. Omitting it keeps the historic
   * behavior (durable auth file) for non-desktop callers.
   *
   * 0.6.20 fresh-signup fix — `opts.freshSignup` is set ONLY by the register
   * flow: a brand-new account has NO agency (and no server data) to import,
   * so the desktop main process must NOT run the staged workspace initial
   * import for it (it showed a fake "importing your data" process and the
   * post-login gate hung on UNKNOWN → 75s timeout → "failed"). The REAL
   * import is triggered by the create-agency flow's setSessionToken call once
   * the agency (and its agencyId) actually exists.
   */
  setSessionToken: (token: string, opts?: { rememberMe?: boolean; freshSignup?: boolean }) => void;
  setAgencyAuthority: (authority: AgencyAuthorityState | null) => void;
  setView: (view: ViewName) => void;
  goBack: () => void;
  toggleSidebar: () => void;
  closeSidebar: () => void;
  logout: () => void;
  setPendingAgencyCode: (code: string | null) => void;
  setOnboarded: (v: boolean) => void;
  /** Task 80 — enable/disable biometric quick-unlock (username = credential owner). */
  setBiometricLogin: (enabled: boolean, username?: string | null) => void;
  /** Task 81 — require a biometric challenge on every app open (account active). */
  setBiometricOnAppOpen: (enabled: boolean) => void;
  /** Task 81 — mark this login as a remember-me session (starts the 3-day window). */
  beginRememberSession: () => void;
  /** Task 81 — forget the remember-me session marker (logout / non-remember login). */
  clearRememberSession: () => void;
  /** Task 81 — record a successful session-token refresh. */
  markSessionRefreshed: () => void;
  /** Task 81 — open the customer-facing agency profile view for this agency. */
  setAgencyProfileId: (id: string | null) => void;
  setBranchProfileId: (id: string | null) => void;
  /** 0.6.128 — open the dedicated reservation page for this agency (+ optional branch label). */
  setReservationTarget: (target: { agencyId: string; branchName?: string | null } | null) => void;
}

// ─── Hash-based navigation helpers ─────────────────────────────────────────

const viewHashMap: Record<ViewName, string> = {
  'landing': '#/',
  'login': '#/login',
  'register': '#/register',
  'customer-home': '#/customer',
  // 0.6.59 — Logs Manager (was missing → Record<ViewName,string> type error)
  'admin-logs-manager': '#/admin/logs-manager',
  'customer-queue': '#/customer/queue',
  'customer-history': '#/customer/history',
  'customer-notifications': '#/customer/notifications',
  'customer-profile': '#/customer/profile',
  'customer-agency-profile': '#/customer/agency-profile',
  'customer-branch-profile': '#/customer/branch-profile',
  'customer-search': '#/customer/search',
  'customer-reservation': '#/customer/reservation',
  'customer-favorites': '#/customer/favorites',
  'customer-settings': '#/customer/settings',
  'customer-analytics': '#/customer/analytics',
  'customer-support': '#/customer/support',
  // 'customer-sms-wallet' removed (UI audit R-6 — dead view, no render case)
  // Chargily hosted-checkout return URL: /#/payment/result?status=success —
  // the generic prefix match in parseHashToView keeps the query params intact
  // while still resolving the view.
  'payment-result': '#/payment/result',
  // Billing 0.6.53 — invoice verification QR target. Resolved via the
  // prefix match in parseHashToView (token rides the hash tail).
  'invoice-verify': '#/invoice/verify',
  // 0.6.148 — category landing pages: the slug rides the hash tail
  // (#/category/lawyers) exactly like the invoice token rides
  // #/invoice/verify/<token>. parseHashToView prefix-matches; the
  // updateHashForView guard below keeps the slug across setView calls.
  'category-landing': '#/category',
  // Public legal pages — base hash; the kind rides the tail (#/legal/privacy,
  // #/legal/terms, #/legal/delete-account), preserved by the
  // updateHashForView guard below.
  'public-legal': '#/legal',
  // 0.6.159 — modern design showcase page (exact hash, no tail to preserve).
  'landing-new': '#/landing-new',
  // Legacy alias — same component as 'landing'.
  'landing-classic': '#/landing-classic',
  'agency-dashboard': '#/agency',
  'agency-settings': '#/agency/settings',
  'agency-employees': '#/agency/employees',
  'agency-profile': '#/agency/profile',
  'agency-reviews': '#/agency/reviews',
  'agency-subscription': '#/agency/subscription',
  'agency-branches': '#/agency/branches',
  'agency-branches-profile': '#/agency/branches-profile',
  'agency-devices': '#/agency/devices',
  'agency-analytics': '#/agency/analytics',
  'agency-support': '#/agency/support',
  'agency-chat': '#/agency/chat',
  'admin-dashboard': '#/admin',
  'admin-transactions': '#/admin/transactions',
  // Task 5 (0.6.53): Billing Manager — merged transactions/invoices/legal view.
  'admin-billing-manager': '#/admin/billing',
  // Task 5-a: Agencies Management group — one hash per view. The existing
  // admin-agencies / admin-services-management hashes are unchanged.
  'admin-agencies-management': '#/admin/agencies-management',
  'admin-agencies': '#/admin/agencies',
  'admin-services-management': '#/admin/services-management',
  'admin-category-manager': '#/admin/category-manager',
  'admin-category-language': '#/admin/category-language',
  'admin-translation-agent': '#/admin/translation-agent',
  // 0.6.152 — AI Services Manager (Agencies Management group).
  'admin-ai-services-manager': '#/admin/ai-services-manager',
  // 0.6.157 — Posters Manager (dedicated top-level manager).
  'admin-posters-manager': '#/admin/posters-manager',
  'admin-legal': '#/admin/legal',
  'admin-audit': '#/admin/audit',
  'admin-users': '#/admin/users',
  'admin-analytics': '#/admin/analytics',
  'admin-tickets': '#/admin/tickets',
  'admin-settings': '#/admin/settings',
  // Platform Settings split (Task 5) — one hash per former section of the
  // long-scroll admin-settings page. #/admin/settings itself stays untouched
  // (now the General/Overview hub) for backward compatibility.
  'admin-settings-vps': '#/admin/settings/vps',
  'admin-settings-providers': '#/admin/settings/providers',
  'admin-settings-maps': '#/admin/settings/maps',
  'admin-settings-payments': '#/admin/settings/payments',
  'admin-settings-security': '#/admin/settings/security',
  'admin-settings-fraud': '#/admin/settings/fraud',
  'admin-settings-faq': '#/admin/settings/faq',
  'admin-settings-config': '#/admin/settings/config',
  // 0.6.156 — Environment Manager.
  'admin-settings-env': '#/admin/settings/environment',
  'admin-settings-financial': '#/admin/settings/financial',
  // r21-6 — unified Payment Center (Gateways + Transfers + Reconciliation).
  'admin-payment-settings': '#/admin/payment-settings',
  'admin-maps': '#/admin/maps', // Task 2-b
  'admin-subscription-plans': '#/admin/subscription-plans',
  'admin-app-settings': '#/admin/app-settings',
  'admin-hardware': '#/admin/hardware',
  'admin-hardware-requests': '#/admin/hardware-requests',
  'admin-enterprise-requests': '#/admin/enterprise-requests',
  // Task 2: Database + Storage Manager group. 'admin-db' was previously
  // MISSING here — clicking it in the sidebar fell through updateHashForView
  // to '#/' (wrong hash reset). Both hashes are exact-matched in
  // parseHashToView via hashViewMap (no prefix-map work needed).
  'admin-db': '#/admin/db',
  'admin-storage': '#/admin/storage',
  'admin-backups': '#/admin/backups',
  // 0.7.25 — Performance Monitoring Engine console
  'admin-monitoring': '#/admin/monitoring',
  'kiosk': '#/kiosk',
  'agency-fullscreen': '#/agency/fullscreen',
  'agency-fullscreen-history': '#/agency/fullscreen/history',
};

const hashViewMap: Record<string, ViewName> = Object.fromEntries(
  Object.entries(viewHashMap).map(([view, hash]) => [hash, view as ViewName])
);

// Prefix matches for views that share a base path
const prefixViewMap: [string, ViewName][] = [
  ['#/agency/fullscreen/history', 'agency-fullscreen-history'],
  ['#/agency/fullscreen', 'agency-fullscreen'],
];

let _suppressHashChange = false;

export function isHashChangeSuppressed(): boolean {
  return _suppressHashChange;
}

export function updateHashForView(view: ViewName): void {
  if (typeof window === 'undefined') return;
  // 0.7.03 — the SPA hash machinery owns the URL ONLY at the SPA root ('/').
  // The public legal pages now live at REAL filesystem routes
  // (/legal/privacy, /legal/terms, /legal/delete-account) and the auth
  // provider + store boot run on EVERY route (root layout). Writing the
  // '#/…' tail onto those clean addresses would pollute the shareable,
  // no-fragment legal URLs the platform publishes — so hash sync is a
  // no-op anywhere except the root path.
  if (window.location.pathname !== '/' && window.location.pathname !== '') return;
  let hash = viewHashMap[view] || '#/';
  // Billing 0.6.53 — the public verification landing carries its token in
  // the hash tail (#/invoice/verify/<token>). setView() rewrites the hash on
  // every navigation; without this guard the QR token would be stripped the
  // moment the view is assigned and the verify screen would read an empty
  // token. Keep the full hash whenever it already carries a token.
  if (view === 'invoice-verify') {
    const current = window.location.hash || '';
    if (/^#\/invoice\/verify\/.+/.test(current)) hash = current;
  }
  // 0.6.148 — category landings carry their slug in the hash tail
  // (#/category/lawyers). setView() rewrites the hash on every navigation;
  // without this guard the slug would be stripped back to bare #/category.
  if (view === 'category-landing') {
    const current = window.location.hash || '';
    if (/^#\/category\/./.test(current)) hash = current;
  }
  // Public legal pages carry their kind in the hash tail (#/legal/privacy,
  // #/legal/terms). setView() rewrites the hash on every navigation; without
  // this guard switching documents from inside the page would snap back to
  // bare #/legal and lose the deep link.
  if (view === 'public-legal') {
    const current = window.location.hash || '';
    if (/^#\/legal\/./.test(current)) hash = current;
  }
  _suppressHashChange = true;
  window.location.hash = hash;
  setTimeout(() => { _suppressHashChange = false; }, 50);
}

export function parseHashToView(hash: string): ViewName | null {
  // Handle #/join/CODE deep link
  const joinMatch = hash.match(/^#\/join\/(.+)$/);
  if (joinMatch) return 'customer-queue';

  // Billing 0.6.53 — #/invoice/verify/<token> public QR landing. The token
  // must survive sanitization, so keep it in the raw hash and let the view
  // read it via parseInvoiceVerifyToken().
  if (/^#\/invoice\/verify\//.test(hash)) return 'invoice-verify';

  // 0.6.148 — #/category/<slug> public category landing pages. The slug must
  // survive sanitization: keep it in the raw hash and let the view read it
  // via parseCategorySlugFromHash().
  if (/^#\/category\//.test(hash)) return 'category-landing';

  // Public legal pages — #/legal/privacy and #/legal/terms. The kind must
  // survive sanitization: keep it in the raw hash and let the view read it
  // via parseLegalKindFromHash().
  if (/^#\/legal\//.test(hash)) return 'public-legal';

  // Handle #/kiosk/CODE deep link
  const kioskMatch = hash.match(/^#\/kiosk\/?(.*)$/);
  if (kioskMatch) {
    if (kioskMatch[1]) {
      try { localStorage.setItem('blasti-kiosk-agency-code', kioskMatch[1]); } catch {}
    }
    return 'kiosk';
  }

  // Exact match
  if (hashViewMap[hash]) return hashViewMap[hash];

  // Specific prefix matches (must check before generic prefix matches)
  for (const [prefix, view] of prefixViewMap) {
    if (hash.startsWith(prefix)) return view;
  }

  // Generic prefix match (e.g., #/customer/queue -> customer-queue)
  for (const [h, v] of Object.entries(hashViewMap)) {
    if (hash.startsWith(h) && h !== '#/') return v;
  }

  return hash === '#/' || hash === '' || hash === '#' ? 'landing' : null;
}

export function parseJoinCodeFromHash(hash: string): string | null {
  const match = hash.match(/^#\/join\/(.+)$/);
  return match ? match[1] : null;
}

/**
 * Billing 0.6.53 — extract the verification token from a
 * `#/invoice/verify/<token>` hash (the payload encoded in the invoice QR).
 */
export function parseInvoiceVerifyToken(hash: string): string | null {
  const match = hash.match(/^#\/invoice\/verify\/([A-Za-z0-9_.\-]+)$/);
  return match ? match[1] : null;
}

/**
 * 0.6.148 — extract the category slug from a `#/category/<slug>` hash.
 * Returns null when the hash carries no recognizable slug (the view falls
 * back to the first category).
 */
export function parseCategorySlugFromHash(hash: string): string | null {
  const match = hash.match(/^#\/category\/([a-z\-]+)/i);
  return match ? match[1].toLowerCase() : null;
}

/**
 * The document kind shown by the public legal page (#/legal/<kind>).
 * 'delete-account' is the account-deletion instructions page — INTENTIONALLY
 * NOT listed on the home page legal section or the landing footer; its URL
 * is managed and shared from the admin Legal & Agreements console
 * (Google Play account-deletion disclosure).
 */
export type PublicLegalKind = 'privacy' | 'terms' | 'delete-account';

/**
 * Public legal pages — extract the document kind from a `#/legal/<kind>`
 * hash. Returns null when the hash carries no recognizable kind (the view
 * falls back to the Privacy Policy).
 */
export function parseLegalKindFromHash(hash: string): PublicLegalKind | null {
  const match = hash.match(/^#\/legal\/(privacy|terms|delete-account)/i);
  return match ? (match[1].toLowerCase() as PublicLegalKind) : null;
}

// Set view from hash
export function setViewFromHash(hash: string): void {
  const view = parseHashToView(hash);
  if (view) {
    useAppStore.getState().setView(view);
  }
}

// Async hydrate from session (no-op placeholder since the store doesn't have real session hydration)
export async function hydrateFromSession(): Promise<void> {
  // Session hydration is handled by the persist middleware rehydration
}

// ─── Auth view detection ────────────────────────────────────────────────────

const AUTH_VIEWS: ViewName[] = ['landing', 'login', 'register'];

function isAuthView(view: ViewName): boolean {
  return AUTH_VIEWS.includes(view);
}

function getDefaultViewForRole(role: UserRole): ViewName {
  switch (role) {
    case 'SUPER_ADMIN': return 'admin-dashboard';
    case 'AGENCY_STAFF':
    case 'AGENCY_OWNER': return 'agency-dashboard';
    case 'CUSTOMER':
    default: return 'customer-home';
  }
}

// ─── State Sanitization (Phase 6b: Null Island Fix) ────────────────────────────

/** Set of all valid ViewName values for runtime validation */
const VALID_VIEW_NAMES: Set<string> = new Set<string>([
  'landing', 'login', 'register',
  'customer-home', 'customer-queue', 'customer-history', 'customer-notifications',
  // 'customer-sms-wallet' removed (UI audit R-6 — dead view, no render case)
  'customer-profile', 'customer-favorites', 'customer-settings',
  'customer-agency-profile',
  'customer-branch-profile',
  'customer-search',
  'customer-reservation',
  'customer-analytics',
  // Chargily payment result — must survive persisted-state sanitization
  // (VALID_VIEW_NAMES is the runtime mirror of the ViewName union).
  'payment-result',
  // Billing 0.6.53 — public invoice verification view (same rationale).
  'invoice-verify',
  // 0.6.148 — public category landing pages (same rationale: must survive
  // persisted-state sanitization instead of bouncing anonymous visitors).
  'category-landing',
  // Public legal pages (same rationale: must survive persisted-state
  // sanitization instead of bouncing anonymous visitors).
  'public-legal',
  // 0.6.159 — modern design showcase page (same public-view rationale).
  'landing-new',
  // Legacy alias of the classic home page (same public-view rationale).
  'landing-classic',
  'agency-dashboard', 'agency-settings', 'agency-employees', 'agency-profile',
  'agency-reviews', 'agency-subscription', 'agency-branches', 'agency-devices',
  'agency-analytics',
  'admin-dashboard', 'admin-transactions', 'admin-agencies', 'admin-audit',
  // Task 5 (0.6.53): Billing Manager — must survive persisted-state
  // sanitization (VALID_VIEW_NAMES mirrors the ViewName union).
  'admin-billing-manager',
  'admin-users', 'admin-analytics', 'admin-settings', 'admin-maps', 'admin-subscription-plans', 'admin-app-settings', 'admin-db',
  'admin-services-management',
  // Task 2: Storage Manager — must survive persisted-state sanitization
  // (VALID_VIEW_NAMES mirrors the ViewName union).
  'admin-storage',
  // Platform Settings split (Task 5) — must survive persisted-state sanitization
  // (VALID_VIEW_NAMES mirrors the ViewName union).
  'admin-settings-vps', 'admin-settings-providers', 'admin-settings-maps',
  'admin-settings-payments', 'admin-settings-security', 'admin-settings-faq',
  // 0.6.164 — Fraud Guard survives persisted-state sanitization.
  'admin-settings-fraud',
  'admin-settings-config', 'admin-settings-env', 'admin-settings-financial',
  // r21-6 — unified Payment Center (survives persisted-state sanitization).
  'admin-payment-settings',
  'admin-hardware', 'admin-enterprise-requests',
  'admin-hardware-requests',
  // 0.6.62 — views added after the original whitelist MUST survive
  // persisted-state sanitization too: a reload while on any of them used to
  // bounce the user back to the landing page (sanitizeViewName → 'landing').
  'admin-logs-manager', 'admin-backups',
  // 0.7.25 — Performance Monitoring Engine (survives persisted-state sanitization)
  'admin-monitoring',
  'admin-legal',
  'admin-agencies-management', 'admin-category-manager', 'admin-category-language',
  'admin-translation-agent', 'admin-tickets',
  // 0.6.152 — AI Services Manager (survives persisted-state sanitization).
  'admin-ai-services-manager',
  // 0.6.157 — Posters Manager (survives persisted-state sanitization).
  'admin-posters-manager',
  'agency-support', 'customer-support',
  'agency-branches-profile', 'agency-chat',
  'kiosk', 'agency-fullscreen', 'agency-fullscreen-history',
]);

/**
 * Validate that a value is a valid ViewName.
 * Returns the value if valid, otherwise falls back to 'landing'.
 */
function sanitizeViewName(view: unknown): ViewName {
  if (typeof view === 'string' && VALID_VIEW_NAMES.has(view)) {
    return forbidLandingInNative(view as ViewName);
  }
  // Invalid view name: 'landing' on web, the dedicated sign-in on native
  // shells (the webapp homepage is forbidden there — 0.6.145).
  return forbidLandingInNative('landing');
}

/**
 * Sanitize the user object by replacing NaN number fields with safe defaults.
 * Also ensures required string fields are actual strings (not null/undefined).
 */
function sanitizeUser(user: unknown): UserState | null {
  if (!user || typeof user !== 'object' || Array.isArray(user)) return null;
  const u = user as Record<string, unknown>;

  // Required string fields — must be non-empty strings
  const id = typeof u.id === 'string' && u.id ? u.id : '';
  const username = typeof u.username === 'string' && u.username ? u.username : '';
  const fullName = typeof u.fullName === 'string' && u.fullName ? u.fullName : '';
  const role = (
    typeof u.role === 'string' &&
    ['CUSTOMER', 'AGENCY_STAFF', 'AGENCY_OWNER', 'SUPER_ADMIN'].includes(u.role)
      ? u.role
      : 'CUSTOMER'
  ) as UserRole;
  const language = typeof u.language === 'string' && ['ar', 'fr', 'en'].includes(u.language) ? u.language : 'ar';

  // If any required field is empty, the user object is too corrupted to use
  if (!id || !username) return null;

  // Optional number field — replace NaN/null with undefined
  const freeSmsCount = typeof u.freeSmsCount === 'number' && !Number.isNaN(u.freeSmsCount)
    ? u.freeSmsCount
    : undefined;

  return {
    id,
    username,
    fullName,
    role,
    language: language as Language,
    avatarUrl: typeof u.avatarUrl === 'string' ? u.avatarUrl : undefined,
    agencyId: typeof u.agencyId === 'string' ? u.agencyId : undefined,
    agencyName: typeof u.agencyName === 'string' ? u.agencyName : undefined,
    agencyNameAr: typeof u.agencyNameAr === 'string' ? u.agencyNameAr : undefined,
    agencyNameFr: typeof u.agencyNameFr === 'string' ? u.agencyNameFr : undefined,
    phoneNumber: typeof u.phoneNumber === 'string' ? u.phoneNumber : undefined,
    email: typeof u.email === 'string' && u.email ? u.email : undefined,
    freeSmsCount,
    createdAt: typeof u.createdAt === 'string' ? u.createdAt : undefined,
    // UID-0.6.14 — immutable account identifier (null for super admin).
    uid: typeof u.uid === 'string' && u.uid ? u.uid : null,
  };
}

/**
 * Ensure isAuthenticated is always a boolean, never null/undefined/NaN.
 */
function sanitizeIsAuthenticated(value: unknown): boolean {
  return value === true;
}

/**
 * Sanitize the entire persisted state, replacing NaN/null/corrupted values
 * with safe defaults. Used by both migrate and merge.
 */
function sanitizePersistedState(state: any): {
  user: UserState | null;
  isAuthenticated: boolean;
  currentView: ViewName;
  pendingAgencyCode: string | null;
  onboarded: boolean;
  sessionToken: string;
  biometricLoginEnabled: boolean;
  biometricUsername: string | null;
  biometricOnAppOpen: boolean;
  rememberSession: boolean;
  sessionStartedAt: number | null;
  lastSessionRefreshAt: number;
} {
  const user = sanitizeUser(state?.user);
  const isAuthenticated = sanitizeIsAuthenticated(state?.isAuthenticated);
  const currentView = sanitizeViewName(state?.currentView);
  const pendingAgencyCode = typeof state?.pendingAgencyCode === 'string' ? state.pendingAgencyCode : null;
  const onboarded = state?.onboarded === true;
  // Task 41 — the session token MUST survive rehydration: it was silently
  // dropped here, so after every reload the UI stayed logged in (the httpOnly
  // cookie kept the API working) while the sync engine found no token and
  // skipped every cycle — the offline DB never caught up until the next
  // fresh login. Validate as a plain string; default to '' when corrupted.
  const sessionToken = typeof state?.sessionToken === 'string' ? state.sessionToken : '';
  // Task 80 — biometric quick-unlock prefs are device-local; sanitize both.
  const biometricLoginEnabled = state?.biometricLoginEnabled === true;
  const biometricUsername = typeof state?.biometricUsername === 'string' && state.biometricUsername
    ? state.biometricUsername
    : null;
  // Task 81 — app-open biometric gate + remember-me session policy fields.
  const biometricOnAppOpen = state?.biometricOnAppOpen === true;
  const rememberSession = state?.rememberSession === true;
  const sessionStartedAt = typeof state?.sessionStartedAt === 'number' && Number.isFinite(state.sessionStartedAt)
    ? state.sessionStartedAt
    : null;
  const lastSessionRefreshAt = typeof state?.lastSessionRefreshAt === 'number' && Number.isFinite(state.lastSessionRefreshAt)
    ? state.lastSessionRefreshAt
    : 0;

  // If user is null but isAuthenticated is true, fix the inconsistency
  const safeIsAuthenticated = user ? isAuthenticated : false;

  // A remember-session marker without an authenticated user is meaningless —
  // drop it so the session-keeper never fights a dead marker.
  const safeRememberSession = rememberSession && !!user && safeIsAuthenticated;
  const safeSessionStartedAt = safeRememberSession ? sessionStartedAt : null;

  // If user is not authenticated but currentView is a protected view, reset to landing
  // — EXCEPT in native shells (mobile APK / desktop app), which boot straight
  // into their dedicated login screen instead of the marketing landing page.
  const safeView = (!user && !isAuthView(currentView))
    ? 'landing'
    : (!user && currentView === 'landing' && isNativeShell() ? 'login' : currentView);

  return {
    user,
    isAuthenticated: safeIsAuthenticated,
    currentView: safeView,
    pendingAgencyCode,
    onboarded,
    sessionToken,
    biometricLoginEnabled,
    biometricUsername,
    biometricOnAppOpen,
    rememberSession: safeRememberSession,
    sessionStartedAt: safeSessionStartedAt,
    lastSessionRefreshAt,
  };
}

// ─── Store ──────────────────────────────────────────────────────────────────

export const useAppStore = create<AppState>()(
  persist(
    (set, get) => ({
      user: null,
      isAuthenticated: false,
      sessionToken: '',
      agencyAuthority: null,
      // Native shells start on their dedicated login screen (never the
      // marketing landing page); web browsers keep the landing page.
      currentView: initialViewForShell(),
      previousView: null,
      sidebarOpen: false,
      pendingAgencyCode: null,
      onboarded: false,
      biometricLoginEnabled: false,
      biometricUsername: null,
      biometricOnAppOpen: false,
      rememberSession: false,
      sessionStartedAt: null,
      lastSessionRefreshAt: 0,
      agencyProfileId: null,
      branchProfileId: null,
      reservationAgencyId: null,
      reservationBranchName: null,

      setSessionToken: (token, opts) => {
        // Task 33-E — fresh auth re-enables everything the revocation guards
        // locked: clear the persisted revoked flag, resume the sync engine's
        // periodic loop (after a 401/403 pause), and drop the pull cursor so
        // the (possibly different) account re-pulls from scratch.
        clearRevoked();
        syncEngine.clearSyncCursor();
        syncEngine.resumeAfterAuth();
        // Task 2-b (sub-task 1) — ONE place writes the token mirrors
        // (blasti-local-api-token + blasti-session-token), honoring the
        // remember-me mode chosen at login (durable localStorage vs
        // sessionStorage + quit/boot purge). Replaces the duplicated
        // localStorage.setItem calls the login forms used to make.
        try { storeSessionToken(token); } catch { /* storage unavailable */ }
        set({ sessionToken: token, agencyAuthority: null });
        // Pass auth token to Electron main process for cloud sync.
        // Task 2-b (sub-task 3): forward the remember-me decision so the main
        // process can honor it (persist blasti-auth.json ONLY when checked,
        // delete any previous durable copy when not).
        const w = window as any;
        const currentUser = useAppStore.getState().user;
        if (w.electronAPI?.setCloudSyncAuth) {
          w.electronAPI.setCloudSyncAuth({
            token,
            user: currentUser,
            ...(opts && typeof opts.rememberMe === 'boolean' ? { rememberMe: opts.rememberMe } : {}),
            // 0.6.20 — register flow only. Main process skips the staged
            // workspace import for fresh signups (nothing to import yet).
            ...(opts?.freshSignup ? { freshSignup: true } : {}),
          });
        }
        // CRITICAL: Also import session into the local API (port 3080)
        // so that when cloud goes down and LAN failover kicks in,
        // the local API accepts requests with this same token.
        // Without this, every offline request gets 401 → "Failed to load data"
        if (w.electronAPI?.setLocalApiSession && currentUser) {
          w.electronAPI.setLocalApiSession({ token, user: currentUser });
          // Also store in localStorage so buildAuthHeaders() can find it
          try { localStorage.setItem('blasti-local-api-token', token); } catch { /* ignore */ }
        } else if (w.electronAPI?.setLocalApiSession && !currentUser) {
          // User might not be set yet — schedule a retry after setState settles
          setTimeout(() => {
            const retryUser = useAppStore.getState().user;
            if (retryUser && w.electronAPI?.setLocalApiSession) {
              w.electronAPI.setLocalApiSession({ token, user: retryUser });
              try { localStorage.setItem('blasti-local-api-token', token); } catch { /* ignore */ }
            }
          }, 500);
        }
        // 0.6.17 first-login fix — every fresh login (and session heal) now
        // immediately re-reads the authoritative profile and merges avatarUrl
        // + uid (+ identity fields) into the session. The login response is
        // whatever the DEPLOYED server returns; against an older API the
        // minted user object can miss the avatar/uid, and the shell then
        // painted initials + no UID chip until the user opened a surface
        // that re-fetches. Deferred so it never competes with the login
        // navigation; coalesced by the helper's dedupe window.
        import('@/lib/user-store-refresh')
          .then(({ schedulePostLoginProfileSync }) => schedulePostLoginProfileSync())
          .catch(() => { /* silent — the focus refresher remains the net */ });
      },

      setUser: (user) => {
        const state = get();
        const prevUserId = state.user?.id ?? null;
        if (prevUserId && user?.id && prevUserId !== user.id) {
          try { ApiClient.wipeGetCache(); } catch { /* ignore */ }
        }
        const isSameUserProfileUpdate =
          Boolean(prevUserId && user?.id && prevUserId === user.id) &&
          state.currentView !== 'landing' &&
          state.currentView !== 'login' &&
          state.currentView !== 'register';
        if (isSameUserProfileUpdate) {
          set({
            user,
            isAuthenticated: true,
          });
        } else {
          const newView = user ? getDefaultViewForRole(user.role) : 'landing';
          _viewHistory.length = 0;
          set({
            user,
            isAuthenticated: !!user,
            currentView: newView,
            previousView: null,
          });
          // Sync hash after state update
          updateHashForView(newView);
        }
        // logs-1 — rebind the remote account logger to this identity and
        // flush the boundary (entries buffered while logged out/under the
        // previous account land with the fresh UID label on the VPS).
        // Dynamic import: the store must not statically depend on the logger
        // (the logger's upload path reads this store through localStorage).
        import('@/lib/remote-logger')
          .then(({ markAuthBoundary }) => markAuthBoundary(user?.uid ?? null))
          .catch(() => { /* logger unavailable — boot logging continues */ });
      },

      setView: (rawView) => {
        // 0.6.145 — native shells can never navigate to the marketing
        // landing page (see forbidLandingInNative). Centralized here so no
        // caller can bypass the ban.
        const view = forbidLandingInNative(rawView);
        set((state) => {
          if (state.currentView && state.currentView !== view) {
            if (_viewHistory[_viewHistory.length - 1] !== state.currentView) {
              _viewHistory.push(state.currentView);
              if (_viewHistory.length > MAX_VIEW_HISTORY) _viewHistory.shift();
            }
          }
          return {
            currentView: view,
            previousView: state.currentView !== view ? state.currentView : state.previousView,
            sidebarOpen: false,
          };
        });
        // 0.6.77 — announce the swap so MOUNTED overlays self-close
        // (notification panel, sidebar dialogs). setView can fire without a
        // user gesture (back button, deep link, authority gate) and swaps the
        // view UNDER an open overlay — any scroll lock or fixed backdrop that
        // overlay owns would otherwise survive until a full refresh (the
        // "page can't scroll until refresh" report).
        if (typeof window !== 'undefined') {
          try { window.dispatchEvent(new CustomEvent('blasti:view-changed', { detail: { view } })); } catch { /* ignore */ }
        }
        // Sync hash after state update
        updateHashForView(view);
      },

      goBack: () => {
        set((state) => {
          const popped = _viewHistory.pop() ?? state.previousView ?? state.currentView;
          // 0.6.145 — a stale previousView must not resurrect the banned
          // landing page inside native shells.
          const newView = forbidLandingInNative(popped);
          const nextPrev = _viewHistory.length > 0 ? _viewHistory[_viewHistory.length - 1] : null;
          // Sync hash
          updateHashForView(newView);
          return {
            currentView: newView,
            previousView: nextPrev,
            sidebarOpen: false,
          };
        });
      },

      toggleSidebar: () =>
        set((state) => ({ sidebarOpen: !state.sidebarOpen })),
      closeSidebar: () =>
        set({ sidebarOpen: false }),

      setPendingAgencyCode: (code) => set({ pendingAgencyCode: code }),

      setBiometricLogin: (enabled, username) =>
        set((state) => ({
          biometricLoginEnabled: enabled,
          biometricUsername: enabled
            ? (username ?? state.biometricUsername ?? null)
            : null,
          // Task 81 — the app-open gate depends on an enrolled credential;
          // killing the master switch kills the gate too.
          biometricOnAppOpen: enabled ? state.biometricOnAppOpen : false,
        })),

      setBiometricOnAppOpen: (enabled) => set({ biometricOnAppOpen: enabled }),

      beginRememberSession: () =>
        set({
          rememberSession: true,
          sessionStartedAt: Date.now(),
          lastSessionRefreshAt: Date.now(),
        }),

      clearRememberSession: () =>
        set({ rememberSession: false, sessionStartedAt: null, lastSessionRefreshAt: 0 }),

      markSessionRefreshed: () => set({ lastSessionRefreshAt: Date.now() }),

      setAgencyProfileId: (id) => set({ agencyProfileId: id }),

      setBranchProfileId: (id) => set({ branchProfileId: id }),

      // 0.6.128 — dedicated reservation page target. `null` clears.
      setReservationTarget: (target) => set({
        reservationAgencyId: target?.agencyId ?? null,
        reservationBranchName: target?.branchName ?? null,
      }),

      // Task 37-e: cache/refill/clear the agency authority. `null` clears.
      setAgencyAuthority: (authority) => set({ agencyAuthority: authority }),

      setOnboarded: (v: boolean) => set({ onboarded: v }),

      logout: () => {
        // r21-8 (counter control) — BEFORE any token is cleared: if this user
        // still CONTROLS a counter, fire the keepalive release-mine so the
        // counter frees immediately instead of waiting out the server-side
        // 3-min heartbeat sweeper. Pure fire-and-forget (the lib swallows
        // everything) — a failure must never block logout.
        try {
          const releaseToken = readPersistedSessionToken();
          if (releaseToken) fireReleaseMine(releaseToken);
        } catch { /* never block logout */ }
        set({
          user: null,
          isAuthenticated: false,
          sessionToken: '',
          // Task 37-e: never leak the previous account's authority cache into
          // the next session.
          agencyAuthority: null,
          // 0.6.145 — native shells land on their sign-in after logout,
          // never the forbidden webapp homepage.
          currentView: forbidLandingInNative('landing'),
          previousView: null,
          sidebarOpen: false,
          pendingAgencyCode: null,
          onboarded: false,
          // Task 81 — a logged-out account has no session to remember; the
          // 3-day window dies with it. Biometric flags are DEVICE-level and
          // deliberately survive (the keystore credential is untouched).
          rememberSession: false,
          sessionStartedAt: null,
          lastSessionRefreshAt: 0,
          agencyProfileId: null,
          branchProfileId: null,
          reservationAgencyId: null,
          reservationBranchName: null,
        });
        // Clear Electron cloud sync auth on logout
        const w = window as any;
        if (w.electronAPI?.clearCloudSyncAuth) {
          w.electronAPI.clearCloudSyncAuth();
        }
        // Also clear local API session and token
        if (w.electronAPI?.clearLocalApiSession) {
          w.electronAPI.clearLocalApiSession();
        }
        // Task 2-b (sub-task 1) — purge every token mirror through the single
        // auth-storage surface (local-api token + native key, both storages).
        try { purgeAuthState(); } catch { /* ignore */ }
        // Task 33-E — drop the sync pull cursor: the next login may be a
        // different account/agency, which must re-pull from sequence 0.
        // NOTE: the revoked flag is deliberately NOT cleared here — only a
        // successful login (setSessionToken → clearRevoked) recovers it.
        syncEngine.clearSyncCursor();
        // cache-1 — wipe the persisted GET-cache snapshot: on shared devices
        // the next account must never read the previous account's data.
        try { ApiClient.wipeGetCache(); } catch { /* ignore */ }
        // Clear persisted storage AFTER set (persist middleware writes during set)
        // Also call the Hono backend logout endpoint to clear the JWT session cookie
        setTimeout(() => {
          if (typeof window !== 'undefined') {
            localStorage.removeItem('blasti-app');
            localStorage.removeItem('blasti-lang');
            // Clear the JWT session cookie by calling the backend logout endpoint,
            // capped at 800ms so slow/stalled sockets can never freeze logout for 10s+.
            Promise.race([
              apiFetch('/api/auth/logout', { method: 'POST' }).catch(() => undefined),
              new Promise((resolve) => setTimeout(resolve, 800)),
            ]).finally(() => { window.location.href = '/'; });
          }
        }, 100);
      },
    }),
    {
      name: 'blasti-app',
      storage: debouncedPersistStorage,
      // Bumped version to 3 to trigger clean rehydrate with fixed partialize
      version: 3,
      partialize: (state) => ({
        // Task 2-b (sub-task 3) — DESKTOP remember-me enforcement: while the
        // session is ephemeral ("Remember me" unchecked) the persisted JSON
        // carries logged-out auth values so a restart can never silently
        // continue the old session. The in-memory store keeps the real state;
        // only the durable copy is gated. Web browsers are unaffected.
        ...(shouldOmitPersistedAuth()
          ? { user: null, isAuthenticated: false, sessionToken: '' }
          : { user: state.user, isAuthenticated: state.isAuthenticated, sessionToken: state.sessionToken }),
        // BUG FIX: Always persist the actual currentView, not 'landing' for unauthenticated users.
        // The previous code was `state.user ? state.currentView : 'landing'` which caused
        // the persist middleware to override view changes (e.g., navigating to login/register)
        // because it would immediately write 'landing' to localStorage and then rehydrate it.
        currentView: state.currentView,
        pendingAgencyCode: state.pendingAgencyCode,
        onboarded: state.onboarded,
        // Task 80 — device-local biometric quick-unlock prefs.
        biometricLoginEnabled: state.biometricLoginEnabled,
        biometricUsername: state.biometricUsername,
        // Task 81 — app-open biometric gate + remember-me session policy
        // (the 3-day wall must survive app restarts to be a real wall).
        biometricOnAppOpen: state.biometricOnAppOpen,
        // Task 2-b (sub-task 3) — the remember-me window fields are AUTH state:
        // an ephemeral session must not leave a remember marker behind either.
        ...(shouldOmitPersistedAuth()
          ? { rememberSession: false, sessionStartedAt: null, lastSessionRefreshAt: 0 }
          : {
              rememberSession: state.rememberSession,
              sessionStartedAt: state.sessionStartedAt,
              lastSessionRefreshAt: state.lastSessionRefreshAt,
            }),
      }),
      // Deep merge with null safety — Phase 6b: sanitize persisted state to prevent
      // NaN/null/corrupted values from leaking into the live store.
      merge: (persistedState: any, currentState: AppState) => {
        if (!persistedState || typeof persistedState !== 'object') return currentState;
        // Sanitize the persisted state before merging to catch NaN, null, invalid views, etc.
        const sanitized = sanitizePersistedState(persistedState);
        return {
          ...currentState,
          ...sanitized,
        };
      },
      // Migrate from version 0/1/2 to version 3 — Phase 6b: uses sanitizePersistedState
      // to validate all fields including NaN number checks, ViewName validation, and
      // boolean enforcement for isAuthenticated.
      migrate: (persistedState: any, version: number) => {
        // Guard against null/corrupted persisted state
        if (!persistedState || typeof persistedState !== 'object' || Array.isArray(persistedState)) {
          return {
            user: null,
            isAuthenticated: false,
            // 0.6.145 — native shells never adopt the forbidden landing view.
            currentView: forbidLandingInNative('landing'),
            pendingAgencyCode: null,
            onboarded: false,
            sessionToken: '',
          };
        }

        // All versions now go through the same sanitization logic
        return sanitizePersistedState(persistedState);
      },
    }
  )
);

// Helper to get the persist API for clearing storage
if (useAppStore.persist) {
  useAppStore.persist.clearStorage = () => {
    if (typeof window !== 'undefined') {
      localStorage.removeItem('blasti-app');
      localStorage.removeItem('blasti-lang');
    }
  };
}















// Helper to set document direction
export function updateDocumentDirection(lang: Language) {
  if (typeof document !== 'undefined') {
    document.documentElement.dir = isRTL(lang) ? 'rtl' : 'ltr';
    document.documentElement.lang = lang;
  }
}
