'use client';

import { useEffect, useState, Suspense, memo, useCallback, useRef } from 'react';
// Task 84 — resilient lazy views: every chunk import gets a timeout + retry
// (a failed/hanging chunk can no longer black-screen a view), plus idle-time
// warming of the chunks the current role is most likely to open next.
import { lazyNamed, warmViews } from '@/lib/lazy-view';
import { useAppStore, updateDocumentDirection, parseLegalKindFromHash } from '@/store/use-app-store';
import { useLanguage } from '@/hooks/use-language';
import { isRTL, type Language } from '@/i18n';
import { getProxiedUrl } from '@/lib/utils';
import { apiFetch } from '@/lib/api-fetch';
import { isApiUnreachable } from '@/lib/api-client';
import { logQueue } from '@/lib/remote-logger';
import { getPendingCheckout } from '@/lib/chargily-checkout';
// 0.6.89 — the background settlement watcher confirms a checkout the moment
// it settles; the focus/visibility resume below must not resurrect the
// waiting screen for a payment that is already confirmed and navigated home.
import { isCheckoutLocallySettled } from '@/lib/payment-settle-watcher';
// 0.6.68 — connection-stability round: a periodic keep-alive keeps the app's
// connection pool to the server warm (no more cold first-request failures)
// and the register view is HARD-GATED on real server reachability.
import { startCloudKeepalive } from '@/lib/cloud-keepalive';
import { ConnectivityGate } from '@/components/auth/connectivity-gate';
// 0.6.129 — server-gated first-session welcome dialog: per-device state lives
// on the API (DeviceRegistration.onboardingCompletedAt), the dialog content
// diverges per account type, and its settings are enforced on completion.
import { completeDeviceOnboarding, fetchOnboardingStatus } from '@/lib/onboarding-device';
import { applyAccountLanguage } from '@/lib/account-language';
// 0.6.148 — stuck-loading forensics (armed once at module evaluation below):
// if the app has not raised __BLASTI_BOOTED__ within ~12s, a bounded diagnostic
// bundle is POSTed to the PUBLIC /api/diagnostics/boot-stall endpoint — the
// missing server-side trail for the recurring "stuck on the loading screen"
// incident.
import { startBootStallReporter } from '@/lib/boot-stall-reporter';

// Auth Views — lazy loaded to reduce initial compilation footprint
// 0.6.159 — the HOME page (#/, view 'landing') is the CLASSIC homepage again.
// LandingNew is the modern design showcase page (#/landing-new) and is
// reached ONLY through the home header's Explore dropdown — never merged
// with the home page, and the home page itself never references it.
const LandingNew = lazyNamed(() => import('@/components/landing/landing-new'), 'LandingNew');
const LandingClassic = lazyNamed(() => import('@/components/landing/landing-classic'), 'LandingClassic');
// 0.6.148 — public per-category marketing landing pages (#/category/<slug>)
const CategoryLanding = lazyNamed(() => import('@/components/landing/category-landing'), 'CategoryLanding');
// Public legal pages (#/legal/privacy, #/legal/terms) — dedicated anonymous
// Privacy Policy / User Agreements readers linked from the home page's
// legal section + footer.
const PublicLegalPage = lazyNamed(() => import('@/components/legal/public-legal-page'), 'PublicLegalPage');
// 0.6.48 — ONE unified login for every platform and account type (no role
// tabs; the server auto-detects the account). The component adapts its layout
// to the REAL app shell (Electron split-screen / Capacitor touch / web card).
const UnifiedLoginForm = lazyNamed(() => import('@/components/auth/unified-login'), 'UnifiedLoginForm');
const RegisterForm = lazyNamed(() => import('@/components/auth/register-form'), 'RegisterForm');
// Task 78 — dedicated MOBILE (Capacitor) auth screens: customer-first,
// touch-first, safe-area aware replacements for the desktop-oriented forms.
const MobileRegisterForm = lazyNamed(() => import('@/components/auth/mobile-register'), 'MobileRegisterForm');

// Customer Views
const CustomerHome = lazyNamed(() => import('@/components/customer/customer-home'), 'CustomerHome');
const CustomerQueue = lazyNamed(() => import('@/components/customer/customer-queue'), 'CustomerQueue');
const CustomerHistory = lazyNamed(() => import('@/components/customer/customer-history'), 'CustomerHistory');
const CustomerProfile = lazyNamed(() => import('@/components/customer/customer-profile'), 'CustomerProfile');
const CustomerNotifications = lazyNamed(() => import('@/components/customer/customer-notifications'), 'CustomerNotifications');
const CustomerFavorites = lazyNamed(() => import('@/components/customer/customer-favorites'), 'CustomerFavorites');
// Task 86: dedicated full-screen customer search (agencies + branches).
const CustomerSearch = lazyNamed(() => import('@/components/customer/customer-search'), 'CustomerSearch');
// 0.6.128: dedicated reservation page — service list → reservation-now /
// more-settings (pinned date+time). Target rides the store.
const CustomerReservation = lazyNamed(() => import('@/components/customer/customer-reservation'), 'CustomerReservation');
const CustomerSettings = lazyNamed(() => import('@/components/customer/customer-settings'), 'CustomerSettings');
// Task 54-d: personal "My Analytics" module (doc-2 §38-44) over the frozen
// 54-a customer endpoints (GET /api/customer/analytics/*).
const CustomerAnalytics = lazyNamed(() => import('@/components/customer/customer-analytics'), 'CustomerAnalytics');
// Support desk — customer side: file complaints/suggestions/questions/notes
// to the super admin and track replies.
const CustomerSupport = lazyNamed(() => import('@/components/customer/customer-support'), 'CustomerSupport');
// Task 81-b: public customer-facing agency profile (info/location/rating/comments).
const CustomerAgencyProfile = lazyNamed(() => import('@/components/customer/customer-agency-profile'), 'CustomerAgencyProfile');
// Task 83-c: customer-facing BRANCH profile (independent per-branch entity).
const CustomerBranchProfile = lazyNamed(() => import('@/components/customer/customer-branch-profile'), 'CustomerBranchProfile');

// Agency Views
const AgencyDashboard = lazyNamed(() => import('@/components/agency/agency-dashboard'), 'AgencyDashboard');
const AgencySettings = lazyNamed(() => import('@/components/agency/agency-settings'), 'AgencySettings');
const AgencyProfile = lazyNamed(() => import('@/components/agency/agency-profile'), 'AgencyProfile');
const AgencySubscription = lazyNamed(() => import('@/components/agency/agency-subscription'), 'AgencySubscription');
const AgencyReviews = lazyNamed(() => import('@/components/agency/agency-reviews'), 'AgencyReviews');
const AgencyEmployees = lazyNamed(() => import('@/components/agency/agency-employees'), 'AgencyEmployees');
const AgencyBranches = lazyNamed(() => import('@/components/agency/agency-branches'), 'AgencyBranches');
// 0.6.142 — dedicated Branches Profile page (rebuilt from scratch): per-branch
// profile cards with their own agency code + QR + print/share workflow.
const AgencyBranchesProfile = lazyNamed(() => import('@/components/agency/agency-branches-profile'), 'AgencyBranchesProfile');
const AgencyDevices = lazyNamed(() => import('@/components/agency/agency-devices'), 'AgencyDevices');
// Task 42-e: dedicated Analytics & Statistics section (self-handles authority
// empty/error states — no AuthorityGate wrapper, like admin-analytics).
const AgencyAnalytics = lazyNamed(() => import('@/components/agency/analytics/analytics-dashboard'), 'AgencyAnalytics');
// Support desk — agency side: file tickets on behalf of the agency and track
// the super admin's replies.
const AgencySupport = lazyNamed(() => import('@/components/agency/agency-support'), 'AgencySupport');
// 0.7.17 — internal agency chat view
const AgencyChat = lazyNamed(() => import('@/components/agency/agency-chat'), 'AgencyChat');
const AgencyFullscreen = lazyNamed(() => import('@/components/agency/agency-fullscreen'), 'AgencyFullscreen');
const AgencyFullscreenHistory = lazyNamed(() => import('@/components/agency/agency-fullscreen-history'), 'AgencyFullscreenHistory');
// Device Views (standalone kiosk, TV board — accessed via ?mode=device&type=KIOSK|TV)
const DeviceKiosk = lazyNamed(() => import('@/components/devices/device-kiosk'), 'DeviceKiosk');
const DeviceTvBoard = lazyNamed(() => import('@/components/devices/device-tv-board'), 'DeviceTvBoard');

// Admin Views
const AdminDashboard = lazyNamed(() => import('@/components/admin/admin-dashboard'), 'AdminDashboard');
const AdminTransactions = lazyNamed(() => import('@/components/admin/admin-transactions'), 'AdminTransactions');
// Task 5 (0.6.53): Billing Manager — merged transactions + invoices + legal
// info view that replaces the old transactions page in the sidebar group.
const AdminBillingManager = lazyNamed(() => import('@/components/admin/admin-billing-manager'), 'AdminBillingManager');
// Task 5-a: "Agencies Management" group — the hub + section-shell wrappers
// for the two legacy panels (back button) + the two new category pages.
// The legacy view names/hashes are unchanged; only the render path gained
// the shell.
const AdminAgenciesManagement = lazyNamed(() => import('@/components/admin/admin-agencies-management'), 'AdminAgenciesManagement');
const AdminAgenciesManagementAgenciesPage = lazyNamed(() => import('@/components/admin/admin-agencies-management-agencies-page'), 'AdminAgenciesManagementAgenciesPage');
const AdminAgenciesManagementServicesPage = lazyNamed(() => import('@/components/admin/admin-agencies-management-services-page'), 'AdminAgenciesManagementServicesPage');
const AdminCategoryManager = lazyNamed(() => import('@/components/admin/admin-category-manager'), 'AdminCategoryManager');
const AdminCategoryLanguage = lazyNamed(() => import('@/components/admin/admin-category-language'), 'AdminCategoryLanguage');
// 0.6.61 — AI Translation Agent console (agent settings + local dictionary + API keys)
const AdminTranslationAgent = lazyNamed(() => import('@/components/admin/admin-translation-agent'), 'AdminTranslationAgent');
// 0.6.152 — AI Services Manager (provider API keys + AI service bindings)
const AdminAiServicesManager = lazyNamed(() => import('@/components/admin/admin-ai-services-manager'), 'AdminAiServicesManager');
// 0.6.157 — Posters Manager (AI poster service: templates + prompts + settings + usage)
const AdminPostersManager = lazyNamed(() => import('@/components/admin/admin-posters-manager'), 'AdminPostersManager');
const AdminAuditLogs = lazyNamed(() => import('@/components/admin/admin-audit-logs'), 'AdminAuditLogs');
// Legal & Agreements — SUPER_ADMIN trilingual document console + consent ledger.
const AdminLegalManager = lazyNamed(() => import('@/components/admin/admin-legal-manager'), 'AdminLegalManager');
const AdminUsers = lazyNamed(() => import('@/components/admin/admin-users'), 'AdminUsers');
const AdminAnalytics = lazyNamed(() => import('@/components/admin/admin-analytics'), 'AdminAnalytics');
const AdminSettings = lazyNamed(() => import('@/components/admin/admin-settings'), 'AdminSettings');
// Task 5: Platform Settings split — one page per former section of the
// admin-settings long-scroll page, grouped in the sidebar under
// "__platform_settings_group__". Each page component owns its padding +
// section header (AdminSettingsSectionPage shell).
const AdminSettingsVpsPage = lazyNamed(() => import('@/components/admin/admin-settings-vps-page'), 'AdminSettingsVpsPage');
const AdminSettingsProvidersPage = lazyNamed(() => import('@/components/admin/admin-settings-providers-page'), 'AdminSettingsProvidersPage');
const AdminSettingsMapsPage = lazyNamed(() => import('@/components/admin/admin-settings-maps-page'), 'AdminSettingsMapsPage');
const AdminSettingsPaymentsPage = lazyNamed(() => import('@/components/admin/admin-payment-gateway-settings'), 'AdminPaymentGatewaySettings');
const AdminSettingsFinancialPage = lazyNamed(() => import('@/components/admin/admin-settings-financial-page'), 'AdminSettingsFinancialPage');
// r21-6 — unified Payment Center (Gateways + Transfers + Reconciliation).
const AdminPaymentSettingsPage = lazyNamed(() => import('@/components/admin/admin-payment-settings'), 'AdminPaymentSettings');
const AdminSettingsSecurityPage = lazyNamed(() => import('@/components/admin/admin-settings-security-page'), 'AdminSettingsSecurityPage');
// 0.6.164 — Fraud Guard settings page.
const AdminSettingsFraudPage = lazyNamed(() => import('@/components/admin/admin-settings-fraud-page'), 'AdminSettingsFraudPage');
const AdminSettingsFaqPage = lazyNamed(() => import('@/components/admin/admin-settings-faq-page'), 'AdminSettingsFaqPage');
const AdminSettingsConfigPage = lazyNamed(() => import('@/components/admin/admin-settings-config-page'), 'AdminSettingsConfigPage');
// 0.6.156 — Environment Manager (Platform Settings, SUPER_ADMIN only).
const AdminSettingsEnvPage = lazyNamed(() => import('@/components/admin/admin-settings-env-page'), 'AdminSettingsEnvPage');
// Task 2-b: standalone super-admin Maps & Location page (same component that
// is also mounted on the admin-settings-maps subsection — promoted to its own view).
const AdminMaps = lazyNamed(() => import('@/components/admin/admin-maps-settings'), 'AdminMapsSettings');
const AdminSubscriptionPlans = lazyNamed(() => import('@/components/admin/admin-subscription-plans'), 'AdminSubscriptionPlans');
const AdminAppSettings = lazyNamed(() => import('@/components/admin/admin-app-settings'), 'AdminAppSettings');
const AdminHardware = lazyNamed(() => import('@/components/admin/admin-hardware'), 'AdminHardware');
const AdminHardwareRequests = lazyNamed(() => import('@/components/admin/admin-hardware-requests'), 'AdminHardwareRequests');
const AdminEnterpriseRequests = lazyNamed(() => import('@/components/admin/admin-enterprise-requests'), 'AdminEnterpriseRequests');
// Support desk — super-admin triage: reply to and resolve incoming tickets.
const AdminTickets = lazyNamed(() => import('@/components/admin/admin-tickets'), 'AdminTickets');
// Database Manager — SUPER_ADMIN PostgreSQL console (browse every table,
// row-level actions, VACUUM/tombstone maintenance).
const AdminDbManager = lazyNamed(() => import('@/components/admin/admin-db-manager'), 'AdminDbManager');
// Storage Manager — SUPER_ADMIN on-disk file store console (Task 2): disk
// usage, per-category breakdown, drill-down browser, orphan/missing cleanup.
const AdminStorageManager = lazyNamed(() => import('@/components/admin/admin-storage-manager'), 'AdminStorageManager');
// Logs Manager — SUPER_ADMIN realtime log analysis console (logs-2 / 0.6.19):
// error fingerprint index + severity + daily per-platform JSON + raw vault.
// Moved OUT of the Storage Manager into its own Database & Storage page.
const AdminLogsManager = lazyNamed(() => import('@/components/admin/admin-logs-manager'), 'AdminLogsManager');
// Backup Manager — SUPER_ADMIN snapshots / auto-backups / external targets
// (download, restore, migrate to S3-R2/Azure/D1/external Postgres).
const AdminBackupManager = lazyNamed(() => import('@/components/admin/admin-backup-manager'), 'AdminBackupManager');
// 0.7.25 — Performance Monitoring Engine console: live request metrics
// (count/avg/P50/P95/P99/RPS/errors), saturation + resources, traces/logs/
// metrics, realtime E2E event latency, connection stability with planned-
// outage exclusion, k6 LOAD/STRESS/SPIKE/SOAK runner + automatic cleanup.
const AdminPerformanceMonitor = lazyNamed(() => import('@/components/admin/admin-performance-monitor'), 'AdminPerformanceMonitor');

// Shared (eagerly imported — lightweight)
import { AgencyAuthorityGate } from '@/components/agency/agency-authority-gate';
import { ErrorBoundary } from '@/components/shared/error-boundary';
import { ConnectionStatus, onCloudStatusChange } from '@/components/shared/connection-status';
import { OfflineDiagnosisPanel } from '@/components/shared/offline-diagnosis-panel';
import { BlastiSkeleton } from '@/components/shared/blasti-skeleton';
import { BootGate } from '@/components/shared/boot-gate';
import { PostLoginSyncGate } from '@/components/shared/post-login-sync-gate';
// Task 81 — biometric app-open lock + remember-me session keeper.
import { BiometricAppLock } from '@/components/shared/biometric-app-lock';
import { startSessionKeeper, SESSION_EXPIRED_EVENT } from '@/lib/session-keeper';
import { initPaymentDeepLinkRouting } from '@/lib/payment-deep-link';
import { usePlatform } from '@/hooks/use-platform';
import { AppHeader } from '@/components/platform/app-header';

// Shared (lazy loaded — heavy components that are conditionally rendered)
const OnboardingWizard = lazyNamed(() => import('@/components/shared/onboarding-wizard'), 'OnboardingWizard');
// NotificationCenter is lazy-loaded INSIDE AppHeader (0.6.131 redesign) —
// the warmViews preloader below still pulls the same chunk.
// Chargily (EDAHABIA / CIB) payment result — full-screen, role-agnostic,
// self-handles the logged-out case (no role gate below).
const PaymentResult = lazyNamed(() => import('@/components/shared/payment-result'), 'PaymentResult');
// Billing 0.6.53 — public invoice/receipt QR verification landing.
const InvoiceVerifyView = lazyNamed(() => import('@/components/shared/billing/invoice-verify-view'), 'InvoiceVerifyView');
// QueueE2ETestPanel removed — test button no longer needed

// ─── Task 84: idle-time view warming ─────────────────────────────────────────
// After the authenticated shell has painted, preload the view chunks the
// current role is most likely to open next (sequential, idle-scheduled —
// never competes with first paint). Dynamic imports of the same module share
// one chunk, so warming here makes the later lazyNamed(...) navigation
// resolve instantly — no chunk download on first tap, no black skeleton.
const WARMED_ROLES = new Set<string>();
function warmRoleViews(role: string): void {
  if (WARMED_ROLES.has(role)) return;
  WARMED_ROLES.add(role);
  const shared: Array<() => Promise<unknown>> = [
    () => import('@/components/shared/NotificationCenter'),
    () => import('@/components/shared/onboarding-wizard'),
    // Chargily payment result — role-agnostic, tiny chunk, and the one view
    // the app may need the instant the customer returns from the gateway.
    () => import('@/components/shared/payment-result'),
  ];
  let roleViews: Array<() => Promise<unknown>> = [];
  if (role === 'CUSTOMER') {
    roleViews = [
      () => import('@/components/customer/customer-queue'),
      () => import('@/components/customer/customer-settings'),
      () => import('@/components/customer/customer-profile'),
      () => import('@/components/customer/customer-history'),
      () => import('@/components/customer/customer-favorites'),
      () => import('@/components/customer/customer-search'),
      () => import('@/components/customer/customer-reservation'),
      () => import('@/components/customer/customer-notifications'),
      () => import('@/components/customer/customer-agency-profile'),
      () => import('@/components/customer/customer-branch-profile'),
      () => import('@/components/customer/customer-support'),
      () => import('@/components/customer/customer-analytics'),
    ];
  } else if (role === 'AGENCY_OWNER' || role === 'AGENCY_STAFF') {
    roleViews = [
      () => import('@/components/agency/agency-settings'),
      () => import('@/components/agency/agency-profile'),
      () => import('@/components/agency/agency-branches'),
      () => import('@/components/agency/agency-employees'),
      () => import('@/components/agency/agency-reviews'),
      () => import('@/components/agency/analytics/analytics-dashboard'),
      () => import('@/components/agency/agency-subscription'),
      () => import('@/components/agency/agency-devices'),
      () => import('@/components/agency/agency-support'),
      () => import('@/components/agency/agency-chat'),
    ];
  } else if (role === 'SUPER_ADMIN') {
    roleViews = [
      () => import('@/components/admin/admin-agencies'),
      () => import('@/components/admin/admin-users'),
      () => import('@/components/admin/admin-transactions'),
      () => import('@/components/admin/admin-audit-logs'),
      () => import('@/components/admin/admin-analytics'),
      () => import('@/components/admin/admin-tickets'),
      () => import('@/components/admin/admin-settings'),
      // Task 5-a: Agencies Management group chunks (hub + wrappers + pages).
      () => import('@/components/admin/admin-agencies-management'),
      () => import('@/components/admin/admin-agencies-management-agencies-page'),
      () => import('@/components/admin/admin-agencies-management-services-page'),
      () => import('@/components/admin/admin-category-manager'),
      () => import('@/components/admin/admin-category-language'),
      // Task 5: Platform Settings subsection pages (one chunk each).
      () => import('@/components/admin/admin-settings-vps-page'),
      () => import('@/components/admin/admin-settings-providers-page'),
      () => import('@/components/admin/admin-settings-maps-page'),
      () => import('@/components/admin/admin-payment-gateway-settings'),
      () => import('@/components/admin/admin-settings-financial-page'),
      // r21-6 — unified Payment Center chunk warmed alongside the settings pages.
      () => import('@/components/admin/admin-payment-settings'),
      () => import('@/components/admin/admin-settings-security-page'),
      () => import('@/components/admin/admin-settings-fraud-page'),
      () => import('@/components/admin/admin-settings-faq-page'),
      () => import('@/components/admin/admin-settings-config-page'),
      () => import('@/components/admin/admin-settings-env-page'),
      () => import('@/components/admin/admin-maps-settings'),
      () => import('@/components/admin/admin-subscription-plans'),
      () => import('@/components/admin/admin-app-settings'),
      () => import('@/components/admin/admin-db-manager'),
      // Task 2: Storage Manager — same admin group, warmed alongside db.
      () => import('@/components/admin/admin-storage-manager'),
      // logs-2 (0.6.19): Logs Manager warmed alongside the other storage pages.
      () => import('@/components/admin/admin-logs-manager'),
    ];
  }
  warmViews([...roleViews, ...shared]);
}

// Platform-specific navigation components
import { PlatformFrame } from '@/components/platform/platform-frame';
import { CustomerNavigation, useCustomerNavPosition } from '@/components/platform/customer-navigation';
import { AdaptiveAgencySidebar, AdaptiveAdminSidebar } from '@/components/platform/adaptive-sidebar';

import {
  X,
  AlertTriangle,
} from 'lucide-react';
import { AnimatePresence, motion } from 'framer-motion';
import { Toaster } from 'sonner';
import { toast } from 'sonner';
import { useTurnAlert } from '@/hooks/use-realtime';
import { AggressiveTurnAlert } from '@/components/customer/AggressiveTurnAlert';

// Chargily return-URL query preservation: the hosted payment page redirects
// the browser to /#/payment/result?status=success|failed, but the hash
// normalization inside setView (updateHashForView) drops the query before the
// payment-result view mounts. Capture the raw params ONCE here at module
// evaluation (runs before any effect) — PaymentResult consumes them as a
// read-once fallback when the live hash no longer carries them.
if (typeof window !== 'undefined' && (window.location.hash || '').startsWith('#/payment/result')) {
  try {
    const qIndex = window.location.hash.indexOf('?');
    if (qIndex >= 0) {
      sessionStorage.setItem('blasti:payment-return-query', window.location.hash.slice(qIndex + 1));
    }
  } catch {
    /* private mode — PaymentResult falls back to its other id sources */
  }
}

// 0.6.148 — arm the client boot-stall reporter at module evaluation (the
// earliest reliable client moment). Healthy boots disarm it via the
// __BLASTI_BOOTED__ check inside the reporter itself.
startBootStallReporter();

// Suspense fallback for lazy-loaded views — branded BLASTI skeleton
function ViewSpinner() {
  return <BlastiSkeleton />;
}

const ViewRouter = memo(function ViewRouter() {
  const currentView = useAppStore((s) => s.currentView);
  const { platform } = usePlatform();

  return (
    <ErrorBoundary>
      <Suspense fallback={<ViewSpinner />}>
        {(() => {
          switch (currentView) {
            case 'landing':
              // 0.6.159 — the home page IS the classic homepage.
              return <LandingClassic />;
            case 'landing-new':
              // The modern design showcase — reached only via the home
              // header's Explore dropdown (home-header.tsx).
              return <LandingNew />;
            case 'landing-classic':
              // Legacy alias — old #/landing-classic bookmarks render the
              // same classic home component.
              return <LandingClassic />;
            case 'login':
              // 0.6.48 — ONE unified login for every platform and account
              // type. The component picks its layout from the REAL app shell
              // (window.electronAPI / window.Capacitor — never the screen
              // size): a phone BROWSER renders the responsive web card and
              // keeps full web powers (including the admin console); the
              // apk/exe shells get their tailored layouts. The server
              // auto-detects the account type from the credentials and
              // enforces the role×platform matrix with a SECRECY-preserving
              // generic error.
              return <UnifiedLoginForm />;
            case 'register':
              // Task 78 — the phone registers through the dedicated 3-step
              // mobile wizard (native camera/gallery avatar, customer-first).
              // 0.6.68 — BOTH forms are wrapped in the connectivity gate: the
              // sign-up page only mounts once the server answered a live
              // reachability probe (verification codes + account confirmation
              // + agency creation are all cloud-native — starting the wizard
              // offline only guarantees a mid-wizard failure).
              return (
                <ConnectivityGate>
                  {platform.isCapacitor || platform.isMobile ? <MobileRegisterForm /> : <RegisterForm />}
                </ConnectivityGate>
              );
            case 'customer-home':
              return <CustomerHome />;
            case 'customer-queue':
              return <CustomerQueue />;
            case 'customer-history':
              return <CustomerHistory />;
            case 'customer-profile':
              return <CustomerProfile />;
            case 'customer-notifications':
              return <CustomerNotifications />;
            case 'kiosk':
              return <DeviceKiosk />;
            case 'customer-favorites':
              return <CustomerFavorites />;
            // Task 86: full-screen search — join flows hand off to home via
            // pendingAgencyCode; profiles open via the store profile ids.
            case 'customer-search':
              return <CustomerSearch />;
            // 0.6.128: dedicated reservation page — reads reservationAgencyId
            // (+ optional branch context) from the store; self-handles null.
            case 'customer-reservation':
              return <CustomerReservation />;
            case 'customer-settings':
              return <CustomerSettings />;
            case 'customer-analytics':
              // Task 54-d: personal analytics — scope is server-locked to the
              // caller (userId); 403/404 handled inside the module.
              return <CustomerAnalytics />;
            case 'customer-support':
              return <CustomerSupport />;
            // Task 81-b: reads agencyProfileId from the store (set by the
            // entry point); self-handles null id / 404 as a friendly state.
            case 'customer-agency-profile':
              return <CustomerAgencyProfile />;
            // Task 83-c: reads branchProfileId from the store (set by the
            // entry points: branch cards, QR deep link ?branch=<subCode>);
            // self-handles null id / 404 as a friendly state.
            case 'customer-branch-profile':
              return <CustomerBranchProfile />;
            case 'agency-dashboard':
              return <AgencyDashboard />;
            // Task 37-e: restricted agency sections pass through the authority
            // gate (owners/managers/staff matrix) — dashboard + history are
            // never gated.
            case 'agency-settings':
              return <AgencyAuthorityGate view="agency-settings"><AgencySettings /></AgencyAuthorityGate>;
            case 'agency-profile':
              return <AgencyAuthorityGate view="agency-profile"><AgencyProfile /></AgencyAuthorityGate>;
            case 'agency-subscription':
              return <AgencyAuthorityGate view="agency-subscription"><AgencySubscription /></AgencyAuthorityGate>;
            case 'agency-reviews':
              return <AgencyAuthorityGate view="agency-reviews"><AgencyReviews /></AgencyAuthorityGate>;
            case 'agency-employees':
              return <AgencyAuthorityGate view="agency-employees"><AgencyEmployees /></AgencyAuthorityGate>;
            case 'agency-branches':
              return <AgencyAuthorityGate view="agency-branches"><AgencyBranches /></AgencyAuthorityGate>;
            // 0.6.142 — Branches Profile (per-branch code + QR workflow page).
            case 'agency-branches-profile':
              return <AgencyAuthorityGate view="agency-branches-profile"><AgencyBranchesProfile /></AgencyAuthorityGate>;
            case 'agency-devices':
              return <AgencyAuthorityGate view="agency-devices"><AgencyDevices /></AgencyAuthorityGate>;
            case 'agency-analytics':
              // Task 42-e: the section self-handles empty/error/unauthorized
              // states — no AuthorityGate (mirrors admin-analytics wiring).
              return <AgencyAnalytics />;
            case 'agency-support':
              return <AgencySupport />;
            // 0.7.17 — internal agency chat (self-handles the plan gate).
            case 'agency-chat':
              return <AgencyChat />;
            case 'agency-fullscreen':
              return <AgencyFullscreen />;
            case 'agency-fullscreen-history':
              return <AgencyFullscreenHistory />;
            case 'admin-dashboard':
              return <AdminDashboard />;
            case 'admin-transactions':
              // 0.6.54 — AdminTransactions is now padding-free (the billing
              // manager owns the shell); the standalone view wraps it here.
              return <div className="p-4 lg:p-6"><AdminTransactions /></div>;
            // Task 5 (0.6.53): Billing Manager — merged transactions/invoices/legal.
            case 'admin-billing-manager':
              return <AdminBillingManager />;
            // Task 5-a: Agencies Management group. 'admin-agencies' and
            // 'admin-services-management' keep their view names + hashes but
            // now render through the section-shell wrappers (back button to
            // the group hub); 'admin-agencies-management' is the hub itself.
            case 'admin-agencies-management':
              return <AdminAgenciesManagement />;
            case 'admin-agencies':
              return <AdminAgenciesManagementAgenciesPage />;
            case 'admin-services-management':
              return <AdminAgenciesManagementServicesPage />;
            case 'admin-category-manager':
              // Task 5-a: agency categories + specialties manager.
              return <AdminCategoryManager />;
            case 'admin-category-language':
              // Task 5-a: per-category terminology overrides (ar/en/fr).
              return <AdminCategoryLanguage />;
            case 'admin-translation-agent':
              // 0.6.61 — AI Translation Agent console.
              return <AdminTranslationAgent />;
            case 'admin-ai-services-manager':
              // 0.6.152 — AI Services Manager (keys + services).
              return <AdminAiServicesManager />;
            case 'admin-posters-manager':
              // 0.6.157 — Posters Manager (AI poster service).
              return <AdminPostersManager />;
            case 'admin-audit':
              return <AdminAuditLogs />;
            // Legal & Agreements — documents (edit-publish/rollback) + ledger.
            case 'admin-legal':
              return <AdminLegalManager />;
            case 'admin-users':
              return <AdminUsers />;
            case 'admin-analytics':
              return <AdminAnalytics />;
            case 'admin-tickets':
              return <AdminTickets />;
            case 'admin-settings':
              // Task 5: General/Overview hub (navigation grid to the
              // subsection pages below). Name + hash kept for backward compat.
              return <AdminSettings />;
            // Task 5: Platform Settings subsections — every page component
            // owns its own p-4 lg:p-6 padding + section header, so no extra
            // wrapper is needed here (same pattern as admin-db).
            case 'admin-settings-vps':
              return <AdminSettingsVpsPage />;
            case 'admin-settings-providers':
              return <AdminSettingsProvidersPage />;
            case 'admin-settings-maps':
              return <AdminSettingsMapsPage />;
            case 'admin-settings-payments':
              return <AdminSettingsPaymentsPage />;
            case 'admin-settings-financial':
              return <AdminSettingsFinancialPage />;
            // r21-6 — unified Payment Center.
            case 'admin-payment-settings':
              return <AdminPaymentSettingsPage />;
            case 'admin-settings-security':
              return <AdminSettingsSecurityPage />;
            // 0.6.164 — Fraud Guard.
            case 'admin-settings-fraud':
              return <AdminSettingsFraudPage />;
            case 'admin-settings-faq':
              return <AdminSettingsFaqPage />;
            case 'admin-settings-config':
              return <AdminSettingsConfigPage />;
            // 0.6.156 — Environment Manager.
            case 'admin-settings-env':
              return <AdminSettingsEnvPage />;
            case 'admin-maps':
              // Task 2-b: standalone Maps & Location — AdminMapsSettings owns
              // no page padding, so the view root provides the standard admin
              // padding here (the admin-settings-maps subsection wraps the
              // same component in its own shell instead).
              return <div className="p-4 lg:p-6"><AdminMaps /></div>;
            case 'admin-subscription-plans':
              return <AdminSubscriptionPlans />;
            case 'admin-app-settings':
              return <AdminAppSettings />;
            case 'admin-hardware':
              return <AdminHardware />;
            case 'admin-hardware-requests':
              return <AdminHardwareRequests />;
            case 'admin-enterprise-requests':
              return <AdminEnterpriseRequests />;
            // Database Manager — SUPER_ADMIN PostgreSQL console. The component
            // owns its own page padding (p-4 lg:p-6), same as admin-settings.
            case 'admin-db':
              return <AdminDbManager />;
            // Storage Manager — SUPER_ADMIN on-disk file store console
            // (Task 2), same padding/fetch conventions as admin-db.
            case 'admin-storage':
              return <AdminStorageManager />;
            // Logs Manager — realtime log analysis console (logs-2 / 0.6.19),
            // moved out of the Storage Manager into its own page.
            case 'admin-logs-manager':
              return <AdminLogsManager />;
            // Backup Manager — snapshots, auto-backups, external targets.
            case 'admin-backups':
              return <AdminBackupManager />;
            // 0.7.25 — Performance Monitoring Engine console
            case 'admin-monitoring':
              return <AdminPerformanceMonitor />;
            // Chargily payment result — NO role gate: renders for every role
            // and self-handles the logged-out case (generic result + login
            // CTA, no polling when unauthenticated).
            case 'payment-result':
              return <PaymentResult />;
            // Billing 0.6.53 — public invoice verification (NO role gate:
            // anonymous camera scans of the invoice QR land here).
            case 'invoice-verify':
              return <InvoiceVerifyView />;
            // 0.6.148 — public category landing page (NO role gate: reached
            // from the homepage header dropdown + shared SEO links).
            case 'category-landing':
              return <CategoryLanding />;
            // Public legal pages — anonymous Privacy Policy / User Agreement
            // readers (NO role gate: footer links + shared deep links land
            // here with or without a session).
            case 'public-legal':
              return <PublicLegalPage />;
            default:
              return <LandingNew />;
          }
        })()}
      </Suspense>
    </ErrorBoundary>
  );
});

// Customer Navigation is now handled by <CustomerNavigation /> from @/components/platform/customer-navigation

// Agency & Admin Sidebars are now handled by <AdaptiveAgencySidebar /> and <AdaptiveAdminSidebar />
// from @/components/platform/adaptive-sidebar

export default function Home() {
  const user = useAppStore((s) => s.user);
  const currentView = useAppStore((s) => s.currentView);
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const closeSidebar = useAppStore((s) => s.closeSidebar);
  const setView = useAppStore((s) => s.setView);
  const setPendingAgencyCode = useAppStore((s) => s.setPendingAgencyCode);
  const pendingAgencyCode = useAppStore((s) => s.pendingAgencyCode);
  const onboarded = useAppStore((s) => s.onboarded);
  const setOnboarded = useAppStore((s) => s.setOnboarded);
  const logout = useAppStore((s) => s.logout);
  const isAuthenticated = useAppStore((s) => s.isAuthenticated);
  // Device mode: standalone kiosk/TV accessed via ?mode=device&type=KIOSK|TV
  const [deviceMode, setDeviceMode] = useState<string | null>(null);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const mode = params.get('mode');
    const type = params.get('type');
    if (mode === 'device' && (type === 'KIOSK' || type === 'TV' || type === 'DISPLAY')) {
      setDeviceMode(type);
    }
  }, []);

  // L17: Reset device mode on URL change (popstate)
  useEffect(() => {
    const onUrlChange = () => {
      const params = new URLSearchParams(window.location.search);
      const mode = params.get('mode');
      const type = params.get('type');
      setDeviceMode(
        mode === 'device' && (type === 'KIOSK' || type === 'TV' || type === 'DISPLAY')
          ? type
          : null
      );
    };
    window.addEventListener('popstate', onUrlChange);
    return () => window.removeEventListener('popstate', onUrlChange);
  }, []);
 const { t, lang } = useLanguage();
  const { platform } = usePlatform();

  // ── Security-0.6.13 — native apps NEVER hold an admin session ──────────
  // The cloud rejects admin logins from the mobile/desktop apps and denies
  // the admin API to their minted sessions (platform claim in the JWT).
  // This boot guard revokes any admin session minted BEFORE that fix that
  // is still persisted on a native shell (web-minted token carried over).
  // NOTE: declared AFTER usePlatform/useLanguage — the dep array reads
  // platform during render, so this effect must sit below those consts.
  useEffect(() => {
    if (!isAuthenticated) return;
    if (!(platform.isElectron || platform.isCapacitor)) return;
    if (user?.role !== 'SUPER_ADMIN') return;
    console.warn('[SECURITY] Admin session on a native app — revoking (mobile/desktop have no admin access)');
    try { toast.error(t('adminLoginNotAllowed')); } catch { /* toast is cosmetic */ }
    logout();
  }, [isAuthenticated, platform.isElectron, platform.isCapacitor, user?.role, logout]);

  // Task 81 — remember-me session policy: while a remember-me session is
  // active the keeper refreshes the token during use and enforces the 3-day
  // hard wall. On expiry it dispatches blasti:session-expired; the listener
  // below tells the customer and returns them to the login screen (where
  // biometric quick-unlock auto-fires when enrolled).
  useEffect(() => {
    startSessionKeeper();
    const onExpired = () => {
      toast.error(t('sessionExpiredTitle'), {
        description: t('sessionExpiredBody'),
        duration: 8000,
      });
      setTimeout(() => { useAppStore.getState().logout(); }, 1500);
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);

  }, []);

  // 0.6.68 — connection-stability heartbeat: keeps the app↔server connection
  // pool warm (DNS/TCP/TLS already established) so the FIRST user action of
  // the session (register/verify/agency create) no longer pays the cold-start
  // connection cost that produced the "fails on the first try, passes on the
  // second" field pattern. Idempotent, invisible, diag-only logging.
  useEffect(() => {
    startCloudKeepalive();
  }, []);
  // Aggressive turn alert — full-screen overlay when customer's turn is called
  // Hook is always called (rules of hooks) but only activates for customers via userId filtering
  const { showTurnAlert, turnAlertData, dismissTurnAlert } = useTurnAlert(user?.role === 'CUSTOMER' ? user?.id : undefined);

  const [showDiagnosis, setShowDiagnosis] = useState(false);
  const [globalAnnouncements, setGlobalAnnouncements] = useState<Array<{ id: string; message: string; type: string; createdAt: string }>>([]);
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(new Set());
  const [showOnboarding, setShowOnboarding] = useState(false);
  // Task 41 — boot splash gate: true once the post-login/reload data sync
  // settled and the authenticated shell may mount. Rearmed on logout.
  const [bootReady, setBootReady] = useState(false);

  // Auto-show diagnosis panel when cloud goes down (desktop app offline transition)
  useEffect(() => {
    const unsub = onCloudStatusChange((isDown) => {
      if (isDown && platform.isElectron) {
 setShowDiagnosis(true);
      }
    });
    return unsub;
  }, [platform.isElectron]);

  // Listen for custom event from ConnectionStatus "Diagnose" button
  useEffect(() => {
    const handler = () => setShowDiagnosis(true);
    window.addEventListener("blasti:show-diagnosis", handler);
    return () => window.removeEventListener("blasti:show-diagnosis", handler);
  }, []);

  // Phase 6c: Hydration mismatch guard — useAppStore reads from localStorage on
  // the client but returns defaults on the server, causing React hydration mismatches.
  // We defer rendering store-dependent content until the client has mounted, so the
  // server-rendered HTML and the initial client render are identical (both showing
  // a loading skeleton). The AuthProvider also guards this, but the Home component
  // itself reads the store directly, so we need our own guard here.
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    // Use queueMicrotask to satisfy the lint rule about synchronous setState in effects,
    // while still setting mounted=true before the next paint.
    queueMicrotask(() => setMounted(true));
  }, []);

  // Native apps (Electron desktop / Capacitor mobile) skip the landing page —
  // they default directly to the login page since they don't need marketing
  // content. On mobile that is the customer-first shared sign-in (agency tab
  // available); on desktop it is the dedicated agency console login.
  useEffect(() => {
    if (!mounted) return;
    if (platform.isNative && !isAuthenticated && currentView === 'landing') {
      setView('login');
    }
  }, [mounted, platform.isNative, isAuthenticated, currentView, setView]);

  // Task 41 — rearm the boot gate whenever the session ends, so the next
  // login (or reload) shows the splash again. Login flips isAuthenticated
  // to true without touching bootReady — it starts false and the gate
  // releases it once the first sync settles.
  useEffect(() => {
    if (isAuthenticated) return;
    queueMicrotask(() => setBootReady(false));
  }, [isAuthenticated]);

  // Task 84 — once the shell is up and we know the role, warm the likely-next
  // view chunks during idle time (once per role per session). Warming is
  // deferred until bootReady so it never competes with the boot sync.
  const warmedBootRef = useRef(false);
  useEffect(() => {
    if (!bootReady || !user?.role) return;
    if (warmedBootRef.current) return;
    warmedBootRef.current = true;
    warmRoleViews(user.role);
  }, [bootReady, user?.role]);

  // 0.6.129 — Show the welcome dialog ONLY for the first session after the
  // account is created, or when the account is opened on a NEW device. The
  // gate is SERVER-SIDE per device (DeviceRegistration.onboardingCompletedAt
  // via /api/user/onboarding/status): a brand-new account has no device rows
  // so the dialog fires; a known device stays silent across reloads and
  // re-logins; an unknown deviceId fires once and completing (or skipping)
  // the dialog marks that device seen. The old localStorage flag + register
  // form event could never distinguish devices or accounts on one browser.
  const onboardingCheckedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!user?.id || onboarded) return;
    // Agency users: wait until the agency-creation wizard is done so the
    // dialog never pops over the create-agency form (existing behavior —
    // gated on user.agencyId being set).
    const isCustomer = user?.role === 'CUSTOMER';
    if (!isCustomer && !user?.agencyId) return;
    if (onboardingCheckedForRef.current === user.id) return;
    onboardingCheckedForRef.current = user.id;
    fetchOnboardingStatus().then(({ showOnboarding }) => {
      if (showOnboarding) {
        // Use setTimeout to avoid synchronous state update during render
        setTimeout(() => setShowOnboarding(true), 800);
      }
    });
  }, [user?.id, user?.agencyId, user?.role, onboarded]);

  // Handle ?claim=TOKEN — auto-import walk-in reservation when QR is scanned externally
  useEffect(() => {
    if (!mounted) return;
    const params = new URLSearchParams(window.location.search);
    const claimToken = params.get('claim');
    if (!claimToken) return;

    const importWalkIn = async () => {
      try {
        const res = await apiFetch('/api/reservations/import-walk-in', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: claimToken }),
        });
        if (res.ok) {
          const data = await res.json();
          // Queue event log — walk-in ticket imported via the ?claim= deep link.
          try {
            const r = data?.reservation;
            logQueue('ticket_imported', `Walk-in ticket ${r?.displayNumber || r?.queueNumber || ''} imported via claim link`.trim(), { agencyId: r?.agency?.id || undefined, ticketId: r?.id, ticketNumber: r?.displayNumber || r?.queueNumber, source: 'import' });
          } catch { /* never block */ }
          toast.success(t('walkInImported') || 'Reservation imported to your queue!');
          setView('customer-queue');
        } else {
          const data = await res.json();
          if (res.status === 401) {
            // Not logged in — store token for after login (no queue event:
            // the import did not fail, it is deferred to the post-login path).
            localStorage.setItem('blasti-pending-claim', claimToken);
            toast.info(t('loginToImport') || 'Please login to import this reservation.');
            setView('login');
          } else {
            // Queue event log — claim-link import failed (endpoint error included).
            try { logQueue('ticket_imported', `Claim-link import failed: ${data?.error || 'rejected'}`, { source: 'import' }, 'error'); } catch { /* never block */ }
            toast.error(data.error || t('invalidTicket') || 'Invalid or expired ticket.');
          }
        }
      } catch {
        // Queue event log — claim-link import network failure.
        try { logQueue('ticket_imported', 'Claim-link import failed — network error', { source: 'import' }, 'error'); } catch { /* never block */ }
        toast.error(t('error') || 'Something went wrong.');
      }
      // Clean URL
      window.history.replaceState({}, '', window.location.pathname);
    };

    if (isAuthenticated && user?.role === 'CUSTOMER') {
      importWalkIn();
    } else if (!isAuthenticated) {
      localStorage.setItem('blasti-pending-claim', claimToken);
      toast.info(t('loginToImport') || 'Please login to import this reservation.');
      setView('login');
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, [mounted, isAuthenticated, user?.role]);

  // After login, check for pending claim
  useEffect(() => {
    if (!isAuthenticated || user?.role !== 'CUSTOMER') return;
    const pending = localStorage.getItem('blasti-pending-claim');
    if (!pending) return;
    localStorage.removeItem('blasti-pending-claim');

    apiFetch('/api/reservations/import-walk-in', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: pending }),
    }).then(res => {
      if (res.ok) {
        // Queue event log — pending-claim walk-in import after login.
        res.json().then((data) => {
          try {
            const r = data?.reservation;
            logQueue('ticket_imported', `Walk-in ticket ${r?.displayNumber || r?.queueNumber || ''} imported after login`.trim(), { agencyId: r?.agency?.id || undefined, ticketId: r?.id, ticketNumber: r?.displayNumber || r?.queueNumber, source: 'import' });
          } catch { /* never block */ }
        }).catch(() => { /* body unreadable — the event above is best-effort */ });
        toast.success(t('walkInImported') || 'Reservation imported to your queue!');
        setView('customer-queue');
      } else {
        // Queue event log — pending-claim import failed.
        try { logQueue('ticket_imported', 'Pending-claim import failed after login', { source: 'import' }, 'error'); } catch { /* never block */ }
        toast.error(t('invalidTicket') || 'Invalid or expired ticket.');
      }
    }).catch(() => {
      // Queue event log — pending-claim import network failure.
      try { logQueue('ticket_imported', 'Pending-claim import failed — network error', { source: 'import' }, 'error'); } catch { /* never block */ }
    });
  }, [isAuthenticated, user?.role]);

  // blasti:// deep links (Capacitor Android) — the hosted Chargily checkout
  // bounces the payer's browser back into the app with
  // blasti://payment/result; this listener routes it to the in-app result
  // view (no-op outside the native shell). Registered once.
  useEffect(() => initPaymentDeepLinkRouting(), []);

  // Chargily (EDAHABIA / CIB) payment return — when the customer comes back
  // from the hosted checkout (focus/visible again, or a fresh app load onto
  // the gateway's /#/payment/result?status=… redirect), route the app to the
  // payment-result view so the settlement poll can run. Only while a pending
  // checkout exists and the caller is logged in; the view itself clears the
  // localStorage marker once the payment settles. Re-runs when the user id
  // changes so a cold-start deep link / pending checkout routes right after
  // auth finishes booting.
  useEffect(() => {
    const checkPendingCheckout = () => {
      try {
        const pc = getPendingCheckout();
        if (!pc) return;
        // 0.6.89 — this exact checkout was already confirmed by the local
        // watcher (window closed, app navigated home). Routing here would
        // flash the "waiting for payment" screen right after the success
        // state — the reported multi-step flow.
        if (isCheckoutLocallySettled(pc.checkoutId)) return;
        const state = useAppStore.getState();
        if (state.currentView !== 'payment-result' && state.user) {
          state.setView('payment-result');
        }
      } catch {
        /* corrupted localStorage — nothing to resume */
      }
    };
    checkPendingCheckout();
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') checkPendingCheckout();
    };
    window.addEventListener('focus', checkPendingCheckout);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('focus', checkPendingCheckout);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [user?.id]);

  // Fetch global announcements (cloud-only endpoint — skip when cloud is known-down)
  useEffect(() => {
    if (!user?.id) return;
    const fetchAnnouncements = async () => {
      // /api/admin/* is cloud-only. When cloud is unreachable, skip to avoid
      // ERR_CONNECTION_REFUSED noise. The announcements will load when cloud returns.
      if (typeof window !== 'undefined' && isApiUnreachable()) return;
      try {
        const res = await apiFetch('/api/admin/announcements');
        if (res.ok) {
          const data = await res.json();
          setGlobalAnnouncements(data.announcements ?? []);
        }
      } catch { /* silent */ }
    };
    fetchAnnouncements();
    // Performance Round — paused while the tab is hidden.
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      fetchAnnouncements();
    }, 60000);
    return () => clearInterval(interval);
  }, [user?.id]);

  // Load dismissed announcements from localStorage
  useEffect(() => {
    try {
      const stored = localStorage.getItem('blasti-dismissed-announcements');
      if (stored) {
        const parsed = JSON.parse(stored);
        // Use setTimeout to avoid setState-in-effect lint warning
        setTimeout(() => setDismissedIds(new Set(parsed)), 0);
      }
    } catch { /* silent */ }
  }, []);

  const dismissAnnouncement = useCallback((id: string) => {
    setDismissedIds(prev => {
      const next = new Set(prev);
      next.add(id);
      localStorage.setItem('blasti-dismissed-announcements', JSON.stringify([...next]));
      return next;
    });
  }, []);

  // Dynamic document title based on current view
  useEffect(() => {
    const titles: Record<string, string> = {
      'landing': 'BLASTI - Smart Queue Management',
      'login': t('login') + ' - BLASTI',
      'register': t('register') + ' - BLASTI',
      'customer-home': t('home') + ' - BLASTI',
      'customer-queue': t('myQueue') + ' - BLASTI',
      'customer-history': t('history') + ' - BLASTI',
      'customer-profile': t('profile') + ' - BLASTI',
      'customer-notifications': t('notifications') + ' - BLASTI',
      'customer-favorites': t('favorites') + ' - BLASTI',
      'customer-search': t('search') + ' - BLASTI',
      'customer-reservation': t('reservationTitle') + ' - BLASTI',
      'customer-analytics': t('myAnalytics.nav.title') + ' - BLASTI',
      'customer-support': t('supportDesk') + ' - BLASTI',
      'agency-dashboard': t('dashboard') + ' - BLASTI',
      'agency-settings': t('settings') + ' - BLASTI',
      'agency-profile': t('profile') + ' - BLASTI',
      'agency-branches-profile': t('branchProfiles') + ' - BLASTI',
      'agency-subscription': t('subscription') + ' - BLASTI',
      'agency-devices': t('devicesConnection') + ' - BLASTI',
      'agency-analytics': t('analytics') + ' - BLASTI',
      'admin-dashboard': t('dashboard') + ' - BLASTI',
      'admin-transactions': t('transactions') + ' - BLASTI',
      // Task 5 (0.6.53): Billing Manager — merged transactions/invoices/legal view.
      'admin-billing-manager': t('billingManager') + ' - BLASTI',
      'invoice-verify': t('billingScannerTitle') + ' - BLASTI',
      // Public legal pages — title follows the hash-tail document kind.
      'public-legal': (parseLegalKindFromHash(window.location.hash) === 'terms'
        ? t('legalUserAgreement')
        : parseLegalKindFromHash(window.location.hash) === 'delete-account'
          ? t('deleteAccountHowTitle')
          : t('privacyPolicy')) + ' - BLASTI',
      'admin-agencies': t('agencies') + ' - BLASTI',
      'admin-audit': t('auditLogs') + ' - BLASTI',
      'admin-legal': t('adminLegalTitle') + ' - BLASTI',
      'admin-users': t('userManagement') + ' - BLASTI',
      'admin-analytics': t('analytics') + ' - BLASTI',
      'admin-tickets': t('supportTickets') + ' - BLASTI',
      'agency-support': t('supportDesk') + ' - BLASTI',
      'agency-chat': t('internalChat') + ' - BLASTI',
    'admin-settings': t('platformSettings') + ' - BLASTI',
    // Task 5: Platform Settings subsection pages.
    'admin-settings-vps': t('settingsVps') + ' - BLASTI',
    'admin-settings-providers': t('settingsProviders') + ' - BLASTI',
    'admin-settings-maps': t('settingsMapsSub') + ' - BLASTI',
    'admin-settings-payments': t('settingsPaymentsGateway') + ' - BLASTI',
    'admin-settings-financial': t('settingsFinancialEngine') + ' - BLASTI',
    // r21-6 — unified Payment Center.
    'admin-payment-settings': t('settingsPaymentCenter') + ' - BLASTI',
    'admin-settings-security': t('settingsSecuritySub') + ' - BLASTI',
    'admin-settings-fraud': t('fraudGuardTitle') + ' - BLASTI',
    'admin-settings-faq': t('settingsFaqSub') + ' - BLASTI',
    'admin-settings-config': t('settingsSystemConfig') + ' - BLASTI',
    // 0.6.156 — Environment Manager.
    'admin-settings-env': t('settingsEnvSub') + ' - BLASTI',
    'admin-maps': t('adminMaps') + ' - BLASTI',
    'admin-subscription-plans': t('subscriptionPlans') + ' - BLASTI',
    'admin-app-settings': t('publicAppsSettings') + ' - BLASTI',
    'admin-db': t('dbManagerTitle') + ' - BLASTI',
    // Task 2: Storage Manager page title.
    'admin-storage': t('storageManagerTitle') + ' - BLASTI',
    // logs-2 (0.6.19): Logs Manager page title.
    'admin-logs-manager': t('logsManagerTitle') + ' - BLASTI',
    // 0.7.25 — Performance Monitoring Engine page title
    'admin-monitoring': t('perfMon.title') + ' - BLASTI',
    'payment-result': t('paymentResultTitle') + ' - BLASTI',
    };
    document.title = titles[currentView] || 'BLASTI';
  }, [currentView, t]);

  // Scroll to top on view change + 0.6.77 scroll-lock self-heal.
  //
  // The reported bug: after in-app navigation a page could not be scrolled
  // until a full refresh. Root causes are scroll locks that survive view
  // swaps: Radix's ref-counted body[data-scroll-locked] (a Dialog/Sheet
  // unmounting on exit-animation delay), useDrawerChrome's manual
  // body.style.overflow, or a stuck framer-motion backdrop. None of those
  // owners reset when setView swaps the view UNDER them. This effect is the
  // defensive last line: on every view change, if no dialog is actually open
  // and the sidebar drawer is closed, force-clear every lock and scroll to
  // the top (window AND the Electron inner scroller — window.scrollTo is a
  // no-op for that container).
  useEffect(() => {
    const clearStaleScrollLocks = () => {
      try {
        const dialogOpen = document.querySelector('[role="dialog"][data-state="open"], [data-state="open"][data-radix-popper-content-wrapper]') !== null;
        // The drawer backdrop may be MOUNTED but invisible (lg:hidden on
        // desktop widths) — only honour locks from overlays that can
        // actually intercept the viewport.
        const drawerBackdropVisible = Array.from(
          document.querySelectorAll('.fixed.inset-0.z-40'),
        ).some((el) => getComputedStyle(el).display !== 'none');
        if (dialogOpen || drawerBackdropVisible) return;
        if (document.body.style.overflow === 'hidden') document.body.style.removeProperty('overflow');
        if (document.body.hasAttribute('data-scroll-locked')) document.body.removeAttribute('data-scroll-locked');
        if (document.documentElement.style.overflow === 'hidden') document.documentElement.style.removeProperty('overflow');
      } catch { /* never break navigation */ }
    };
    clearStaleScrollLocks();
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
    const scroller = document.querySelector('[data-app-scroller]');
    if (scroller) scroller.scrollTop = 0;
  }, [currentView]);

  // Update document direction on language change
  useEffect(() => {
    updateDocumentDirection(lang);
  }, [lang]);

  // Initialize direction from localStorage on mount
  useEffect(() => {
    const stored = localStorage.getItem('blasti-lang') as Language | null;
    if (stored) {
      updateDocumentDirection(stored);
    } else {
      updateDocumentDirection('ar');
    }
    // Session validation is handled by AuthProvider — no need to duplicate here
  }, []);

  // Handle deep links: ?code=CLINIC01
  // Skip when device mode is active (URL has ?mode=device) — device mode handles its own params
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    // Don't interfere with device mode URLs
    if (params.get('mode') === 'device') return;
    const code = params.get('code');
    if (code) {
      setPendingAgencyCode(code);
      window.history.replaceState({}, '', window.location.pathname);
    }
    // Task 83-c — branch QR deep link: ?branch=<subCode> (encoded in every
    // branch QR code). Parked in sessionStorage until the user is
    // authenticated (QR scans land on logged-out browsers too); the effect
    // below resolves it into the branch profile view.
    const branchSubCode = params.get('branch');
    if (branchSubCode) {
      sessionStorage.setItem('blasti:pending-branch', branchSubCode);
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, [setPendingAgencyCode]);

  // Task 83-c — resolve a parked ?branch=<subCode> deep link once the
  // customer is authenticated: sub-code → branch id → branch profile view.
  // Resolution failure (unknown/retired code) clears the park silently —
  // the user just lands on home.
  useEffect(() => {
    if (user?.role !== 'CUSTOMER') return;
    const pendingBranch = sessionStorage.getItem('blasti:pending-branch');
    if (!pendingBranch) return;
    sessionStorage.removeItem('blasti:pending-branch');
    let cancelled = false;
    apiFetch(`/api/agencies/branches/by-code/${encodeURIComponent(pendingBranch)}`)
      .then(async (res) => {
        if (!res.ok) return;
        const data = await res.json().catch(() => null);
        const branchId: string | undefined = data?.branch?.id;
        if (!branchId || cancelled) return;
        useAppStore.getState().setBranchProfileId(branchId);
        useAppStore.getState().setView('customer-branch-profile');
      })
      .catch(() => { /* deep-link best effort */ });
    return () => { cancelled = true; };
  }, [user?.role]);

  // When user is authenticated as customer and has pending agency code, navigate to customer-home
  // The customer-home component will pick up the code and auto-fetch agency detail
  useEffect(() => {
    if (user?.role === 'CUSTOMER' && pendingAgencyCode && currentView !== 'customer-home') {
      setView('customer-home');
    }
  }, [user?.role, pendingAgencyCode, currentView, setView]);

  const isUserAuthenticated = !!user;
  const isCustomer = user?.role === 'CUSTOMER';
  const isAgency = user?.role === 'AGENCY_STAFF' || user?.role === 'AGENCY_OWNER';
  const isAdmin = user?.role === 'SUPER_ADMIN';

  // Device mode: render fullscreen kiosk/TV without any chrome (no sidebar, no header)
  if (deviceMode) {
    return (
      <ErrorBoundary>
        <Suspense fallback={<BlastiSkeleton />}>
          {deviceMode === 'KIOSK' ? <DeviceKiosk /> : <DeviceTvBoard />}
        </Suspense>
      </ErrorBoundary>
    );
  }

  // Phase 6c: Hydration mismatch guard — render a loading skeleton until the
  // client has mounted and the store is hydrated. This ensures the server-rendered
  // output and the initial client render are identical (both showing a loading state),
  // preventing React hydration warnings. The AuthProvider also guards rehydration,
  // but the Home component itself reads the store directly.
  if (!mounted) {
    return (
      <div className="min-h-dvh flex items-center justify-center bg-background">
        <BlastiSkeleton />
      </div>
    );
  }

  // Auth pages render full-screen with their own layouts. The Chargily
  // payment-result joins this branch: full-screen for every role, and it
  // self-handles the logged-out case (generic result + login CTA) — so it
  // must never be bounced to landing/login by the guard below.
  // Billing 0.6.53: the public invoice QR verification landing joins too —
  // anonymous camera scans land here with no session, full-screen, no chrome.
  const isAuthPage = currentView === 'landing' || currentView === 'login' || currentView === 'register'
    || currentView === 'payment-result'
    || currentView === 'invoice-verify'
    // 0.6.148 — public category landing pages render full-screen without the
    // authed shell, for anonymous visitors AND logged-in users alike.
    || currentView === 'category-landing'
    // Public legal pages render full-screen without the authed shell, for
    // anonymous visitors AND logged-in users alike.
    || currentView === 'public-legal'
    // 0.6.159 — the modern design showcase page is equally public (reached
    // only via the home header's Explore dropdown).
    || currentView === 'landing-new'
    // Legacy alias of the classic home page.
    || currentView === 'landing-classic';

  // Agency fullscreen mode bypasses sidebar + header
  if (currentView === 'agency-fullscreen' || currentView === 'agency-fullscreen-history') {
    return (
      <>
        <AnimatePresence mode="wait">
          <motion.div
            key={currentView}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.3 }}
          >
            {currentView === 'agency-fullscreen' ? <AgencyFullscreen /> : <AgencyFullscreenHistory />}
          </motion.div>
        </AnimatePresence>
        <Toaster richColors position="top-center" />
      </>
    );
  }

  // Safety: if not authenticated but on a protected view, redirect to landing (web)
  // or login (native apps). This handles stale Zustand persisted state after page reload.
  if (!isAuthenticated && !isAuthPage) {
    const fallbackView = platform.isNative ? 'login' : 'landing';
    // Use setTimeout to avoid setState during render
    setTimeout(() => setView(fallbackView), 0);
    return (
      <>
        <AnimatePresence mode="wait">
          <motion.div
            key={fallbackView}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.2 }}
          >
            {/* 0.6.48 — the unified login covers every shell; any browser
                — including a phone browser — falls back to the landing page.
                0.6.160 — the fallback is the CLASSIC home page (the ViewRouter
                maps 'landing' → LandingClassic; the pre-0.6.159 LandingNew
                reference here bypassed the ViewRouter and rendered the
                modern showcase for an unauthenticated 'landing' route). */}
            {fallbackView === 'login' ? (
              <UnifiedLoginForm />
            ) : <LandingClassic />}
          </motion.div>
        </AnimatePresence>
        <Toaster richColors position="top-center" />
        <OfflineDiagnosisPanel
          open={showDiagnosis}
          onClose={() => setShowDiagnosis(false)}
          autoRun={showDiagnosis}
        />
      </>
    );
  }

  if (isAuthPage || !isAuthenticated) {
    return (
      <>
        <AnimatePresence mode="wait">
          <motion.div
            key={currentView}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.2 }}
          >
            <ViewRouter />
          </motion.div>
        </AnimatePresence>
        <Toaster richColors position="top-center" />
        <OfflineDiagnosisPanel
          open={showDiagnosis}
          onClose={() => setShowDiagnosis(false)}
          autoRun={showDiagnosis}
        />
      </>
    );
  }

  // Task 41 — Boot splash: wait for the offline DB + the first real sync of
  // this session before mounting the authenticated shell. Replaces (not
  // overlays) the shell so dashboard screens cannot fire their fetches
  // mid-sync and flash "Failed to load data". Bounded — see boot-gate.tsx.
  if (!bootReady) {
    return <BootGate onDone={() => setBootReady(true)} />;
  }

  return (
    <PlatformFrame>
    <div className="min-h-dvh flex bg-gray-50 dark:bg-gray-950" dir={isRTL(lang) ? 'rtl' : 'ltr'}>
      {/* Sidebar for agency/admin — adaptive to platform */}
      {isAgency && <AdaptiveAgencySidebar open={sidebarOpen} onClose={closeSidebar} />}
      {isAdmin && <AdaptiveAdminSidebar open={sidebarOpen} onClose={closeSidebar} />}

      {/* Main Content */}
      {/* 0.6.51 mobile audit — on phone browsers (platform.isMobile) the agency
          shell renders a FIXED bottom action bar (h-14 + safe-area, see
          AdaptiveAgencySidebar). Without a compensating padding the bar
          overlays the last section of EVERY agency page — exactly the
          "bottom components missing / can't scroll down" field report. The
          padding stays at ALL widths for isMobile (Android tablets still
          draw the bar past md/lg) and only applies on the mobile platform —
          desktop browsers have no bottom bar and no padding. */}
      <main className={`flex-1 min-w-0 ${isAgency || isAdmin ? 'lg:ms-64' : ''} ${platform.isMobile ? 'pb-[calc(3.5rem+env(safe-area-inset-bottom,0px))]' : ''}`}>
        {/* Connection status banner — shows when offline */}
        <ConnectionStatus />

        {/* Top bar for agency/admin — 0.6.131 modern redesign (app-header.tsx).
            0.6.51 sticky offset respects the notch safe area (viewport-fit=cover);
            the design tokens are shared with the customer navigation + bell. */}
        {(isAgency || isAdmin) && (
          <AppHeader onMenu={toggleSidebar} userId={user?.id} />
        )}

        {/* Customer navigation — platform-adaptive: Electron gets top tab bar, others get slim top strip + bottom nav.
            Task 79-a: the old chrome strip (NotificationBadge + NotificationCenter + PlatformSwitcher + LanguageSwitcher +
            ThemeToggle) that rendered here was REMOVED — the single bell + all controls now live inside CustomerNavigation. */}
        {isCustomer && (
          <CustomerNavigation />
        )}

        {/* Global Announcements Banner */}
        {isAuthenticated && globalAnnouncements.length > 0 && (
          <div className="px-4 pt-3">
            <AnimatePresence>
              {globalAnnouncements
                .filter(a => !dismissedIds.has(a.id))
                .slice(0, 3)
                .map((announcement) => (
                  <motion.div
                    key={announcement.id}
                    initial={{ opacity: 0, y: -10 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -10 }}
                    transition={{ duration: 0.3 }}
                    className="mb-2 last:mb-0"
                  >
                    <div className={`flex items-start gap-3 p-3 rounded-xl border backdrop-blur-sm ${
                      announcement.type === 'URGENT'
                        ? 'bg-rose-50 dark:bg-rose-900/10 border-rose-200/50 dark:border-rose-800/30'
                        : announcement.type === 'WARNING'
                        ? 'bg-amber-50 dark:bg-amber-900/10 border-amber-200/50 dark:border-amber-800/30'
                        : 'bg-emerald-50 dark:bg-emerald-900/10 border-emerald-200/50 dark:border-emerald-800/30'
                    }`}>
                      <div className={`h-9 w-9 rounded-lg flex items-center justify-center flex-shrink-0 ${
                        announcement.type === 'URGENT'
                          ? 'bg-rose-200 dark:bg-rose-900/30'
                          : announcement.type === 'WARNING'
                          ? 'bg-amber-200 dark:bg-amber-900/30'
                          : 'bg-emerald-200 dark:bg-emerald-900/30'
                      }`}>
                        <AlertTriangle className={`h-4 w-4 ${
                          announcement.type === 'URGENT'
                            ? 'text-rose-600 dark:text-rose-400'
                            : announcement.type === 'WARNING'
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-emerald-600 dark:text-emerald-400'
                        }`} />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm text-foreground line-clamp-2">{announcement.message}</p>
                        <p className="text-[10px] text-muted-foreground mt-0.5">
                          {announcement.type === 'URGENT' ? t('announcementTypeUrgent') : announcement.type === 'WARNING' ? t('announcementTypeWarning') : t('announcementTypeInfo')}
                          {' · '}{new Date(announcement.createdAt).toLocaleDateString(lang === 'ar' ? 'ar-DZ' : lang === 'fr' ? 'fr-DZ' : 'en-US', { month: 'short', day: 'numeric' })}
                        </p>
                      </div>
                      <button
                        onClick={() => dismissAnnouncement(announcement.id)}
                        className="flex-shrink-0 h-7 w-7 flex items-center justify-center text-muted-foreground hover:text-foreground rounded-md hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
                        aria-label={t('dismiss')}
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </motion.div>
                ))}
            </AnimatePresence>
          </div>
        )}

        {/* Page content — keyed CSS enter animation instead of
            AnimatePresence mode="wait": a lazy view suspending on FIRST
            navigation could leave the framer-motion enter animation stuck at
            opacity 0 (blank view until the next navigation). A plain CSS
            animation cannot get stuck — it always plays to completion. */}
        <div className={isCustomer ? 'pt-2' : ''}>
          <div key={currentView} className="blasti-view-enter">
            <ViewRouter />
          </div>
        </div>

        {/* Customer bottom nav is handled by CustomerNavigation above */}
      </main>

      <Toaster richColors position="top-center" />


      {/* Task 46: Post-login initial-sync loading gate — holds the UI on a
          branded progress screen until the desktop workspace import is done
          (Electron only, only when the workspace is not READY yet). */}
      <PostLoginSyncGate />

      {/* Task 81 — biometric app lock: when "ask for biometrics every time
          the app opens" is enabled and the account is active, this full-
          screen gate challenges biometrics on launch/background-return. */}
      <BiometricAppLock />

      {/* Aggressive Turn Alert — full-screen overlay for customers */}
      <AggressiveTurnAlert
        visible={showTurnAlert}
        ticketNumber={turnAlertData?.ticketNumber || ''}
        agencyName={turnAlertData?.agencyName || ''}
        counterName={turnAlertData?.counterName}
        onDismiss={dismissTurnAlert}
      />

      {/* Offline Diagnosis Panel — auto-shown when cloud goes down in Electron */}
      <OfflineDiagnosisPanel
        open={showDiagnosis}
        onClose={() => setShowDiagnosis(false)}
        autoRun={showDiagnosis}
      />

      {/* Onboarding Wizard — lazy loaded */}
      {showOnboarding && user && (
        <Suspense fallback={null}>
          <OnboardingWizard
          open={showOnboarding}
          user={user}
          onComplete={async (prefs) => {
            // 0.6.129 — the dialog's choices are ENFORCED: they persist to
            // the account and drive the notification router / reminder jobs
            // until changed from the settings pages (customer settings + the
            // agency account-preferences card).
            try {
              const res = await apiFetch('/api/user/profile', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  ...(prefs.language ? { language: prefs.language } : {}),
                  ...(prefs.reminderMinutes != null ? { reminderMinutes: prefs.reminderMinutes } : {}),
                  ...(prefs.smsNotificationsEnabled != null ? { smsNotificationsEnabled: prefs.smsNotificationsEnabled } : {}),
                  ...(prefs.notificationPref ? { notificationPref: prefs.notificationPref } : {}),
                  ...(prefs.notificationPreferences ? { notificationPreferences: prefs.notificationPreferences } : {}),
                }),
              });
              if (res.ok) {
                toast.success(t('preferencesSaved'));
              }
            } catch {
              // silent
            }
            // Apply the language choice instantly (pre-login store + authed
            // store + server row — applyAccountLanguage is idempotent with
            // the PATCH above).
            if (prefs.language) {
              void applyAccountLanguage(prefs.language);
            }
            // Mark THIS device onboarded — the server-side per-device gate
            // keeps the dialog silent on this device from now on.
            await completeDeviceOnboarding();
            setOnboarded(true);
            setShowOnboarding(false);
          }}
          onSkip={() => {
            // Skipping still marks the device seen — the dialog is a
            // first-session experience; the account keeps its defaults and
            // every setting remains editable from the settings pages.
            void completeDeviceOnboarding();
            setOnboarded(true);
            setShowOnboarding(false);
            toast.info(t('onboardingSkipped'));
          }}
        />
        </Suspense>
      )}

      {/* Dark mode toggle is available in the header (ThemeToggle) — removed the extra floating button. */}

      {/* E2E Queue Test Panel removed */}
    </div>
    </PlatformFrame>
  );
}
