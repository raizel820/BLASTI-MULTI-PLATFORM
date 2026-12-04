/**
 * Chargily checkout client helpers — shared by every payment surface
 * (subscriptions, SMS packs, hardware/device orders).
 *
 * Flow (all platforms: web browser, Capacitor mobile, Electron desktop):
 *   1. startChargilyCheckout() → POST /api/payment/create-checkout
 *   2. the pending checkout is persisted in localStorage so the
 *      payment-result view can pick it up when the customer returns
 *      (same tab, another tab, or after re-focusing the app shell)
 *   3. the customer is sent to the hosted Chargily page (EDAHABIA / CIB)
 *   4. on return, /#/payment/result polls GET /api/payment/checkout/:id —
 *      the API settles the payment even without a webhook (poll fallback),
 *      so the ONLY setup needed from the super admin is entering the keys.
 */

import { apiFetch } from '@/lib/api-fetch';
import { getCloudApiBaseUrl } from '@/lib/api-client';
import { logTx } from '@/lib/remote-logger';
import { IN_APP_PAYMENTS_ENABLED, PAYMENTS_DISABLED_MESSAGE } from '@/lib/app-edition';

export const PENDING_CHECKOUT_KEY = 'blasti-pending-checkout';

/** Custom-scheme deep link the Capacitor Android shell AND the Electron
 *  desktop app both register (AndroidManifest BROWSABLE intent-filter /
 *  main.js setAsDefaultProtocolClient — see payment-deep-link.ts). */
const MOBILE_DEEP_LINK = 'blasti://payment/result';

export interface PendingCheckout {
  checkoutId: string;
  /** 'subscription' | 'sms' | 'hardware' */
  type: string;
  amount: number;
  createdAt: number;
  /** Where to send the user when they leave the result page. */
  returnView?: string;
  /**
   * 0.6.90 — the hosted gateway URL. Kept so the success dialog can offer
   * "verify on the Chargily platform" (opens the gateway confirmation page
   * in the system browser, user-initiated) after the checkout settles.
   */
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

// ─── localStorage persistence ───────────────────────────────────────────────

export function setPendingCheckout(p: PendingCheckout): void {
  try {
    localStorage.setItem(PENDING_CHECKOUT_KEY, JSON.stringify(p));
  } catch {
    /* private mode — payment-result falls back to GET /api/payment/pending */
  }
}

export function getPendingCheckout(): PendingCheckout | null {
  try {
    const raw = localStorage.getItem(PENDING_CHECKOUT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PendingCheckout;
    // Ignore stale entries older than 24h.
    if (!parsed?.checkoutId || Date.now() - (parsed.createdAt || 0) > 24 * 60 * 60 * 1000) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearPendingCheckout(): void {
  try {
    localStorage.removeItem(PENDING_CHECKOUT_KEY);
  } catch {
    /* ignore */
  }
}

// ─── Checkout creation + redirect ───────────────────────────────────────────

/**
 * Device-local / non-routable hosts can NEVER be public redirect targets —
 * the hosted Chargily page lives on the gateway's servers, so redirecting it
 * to `localhost` / a LAN IP / the device's WebView origin lands the payer on
 * a dead "site can't be reached" page (the exact "redirect back to the app
 * is broken" report). Used to reject such origins when resolving the
 * success/failure return URL.
 */
function isNonPublicHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === 'localhost' || h.endsWith('.localhost') ||
    h === '127.0.0.1' || h === '0.0.0.0' || h === '[::1]' || h === '::1' ||
    h.startsWith('10.') || h.startsWith('192.168.') || h.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
    h.endsWith('.local')
  );
}

/** True inside the Capacitor native shell (Android/iOS WebView). */
function isCapacitorShell(): boolean {
  try {
    const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
    return !!(cap?.isNativePlatform?.());
  } catch {
    return false;
  }
}

/** True inside the Electron desktop shell (the renderer of the packaged app
 *  or the dev app — main.js exposes the preload bridge as electronAPI). */
function isElectronShell(): boolean {
  try {
    return !!(window as unknown as { electronAPI?: unknown }).electronAPI;
  } catch {
    return false;
  }
}

/**
 * Resolve the return hints sent with create-checkout:
 *   - `returnUrl` — the PUBLIC web origin the hosted gateway should send the
 *     payer back to. On a regular browser this is simply the SPA origin.
 *     Inside a native shell (Capacitor WebView = `https://localhost`,
 *     Electron loading the bundled SPA = `http://127.0.0.1:3080`) the page
 *     origin is device-local, so the CLOUD origin this shell already talks
 *     to (the same domain serves the SPA) is used instead.
 *   - `deepLink` — Capacitor AND Electron: the `blasti://payment/result`
 *     scheme both shells register. The API appends it (encoded) to the
 *     success and failure URLs; when the payer's browser lands on the result
 *     page it immediately bounces into the app that started the payment
 *     (payment-deep-link.ts routes it to the in-app settlement poll).
 *
 * An explicit returnUrl from the caller always wins (payload spread below).
 */
function computeReturnHints(): { returnUrl?: string; deepLink?: string } {
  if (typeof window === 'undefined') return {};

  let returnUrl: string | undefined;
  const origin = window.location.origin;
  if (/^https?:\/\//i.test(origin)) {
    try {
      const u = new URL(origin);
      if (!isNonPublicHost(u.hostname)) returnUrl = u.origin;
    } catch { /* ignore */ }
  }

  if (!returnUrl) {
    // Device-local page origin — fall back to the cloud origin the shell
    // resolves for API traffic (locked baked URL on release mobile builds,
    // BLASTI_CLOUD_URL on desktop).
    const cloud = getCloudApiBaseUrl();
    if (cloud && /^https?:\/\//i.test(cloud)) {
      try {
        const u = new URL(cloud);
        if (!isNonPublicHost(u.hostname)) returnUrl = u.origin;
      } catch { /* ignore */ }
    }
  }

  // The deep-link bounce makes sense on Capacitor AND Electron — both shells
  // register the blasti:// handler. Without it the desktop payer stayed on
  // the web app after paying (0.6.37 report) instead of returning to the app.
  //
  // 0.6.76 — the deep link is now INDEPENDENT of the resolved returnUrl.
  // Previously it was only issued when a PUBLIC origin had been resolved —
  // but a shell page origin is always device-local (Capacitor =
  // https://localhost, Electron = http://127.0.0.1:3080) and a shell's cloud
  // fallback can be a LAN address too, so real desktop/mobile payments went
  // out with NO `deep` param: after paying, the gateway dropped the payer on
  // the web result page in the browser forever (the "always to webapp"
  // report) while the app kept waiting. The API resolves the public base on
  // its own — the deep param only needs to ride along.
  const deepLink = isCapacitorShell() || isElectronShell() ? MOBILE_DEEP_LINK : undefined;
  return { returnUrl, deepLink };
}

/**
 * Create a Chargily checkout and send the customer to the hosted payment
 * page. Throws with a human-readable message on failure.
 *
 * @param payload - The POST /api/payment/create-checkout body
 *   (type + paymentMethod + per-type fields; see the API route).
 * @param opts.returnView - Optional view name to return to afterwards.
 */
export async function startChargilyCheckout(
  payload: Record<string, unknown>,
  opts?: { returnView?: string },
): Promise<CreateCheckoutResponse> {
  // 0.6.135 — SOURCE-LEVEL PLAY EDITION GATE (defense-in-depth).
  // Even if a future UI change forgets the IN_APP_PAYMENTS_ENABLED check, no
  // checkout session can EVER be created from the Google Play edition. Callers
  // surface the thrown message in their toast.error handler.
  if (!IN_APP_PAYMENTS_ENABLED) {
    throw new Error(PAYMENTS_DISABLED_MESSAGE);
  }
  // Return-target hints — computed here (NOT by the callers) so every
  // payment surface gets the fix; explicit payload fields still win.
  const hints = computeReturnHints();
  const txType = typeof payload.type === 'string' ? payload.type : 'unknown';
  // 0.6.81 — REAL-TIME funnel: the request left the UI (server logs the
  // ledger-truth checkout_created / checkout_failed separately).
  logTx('checkout_creating', `${txType} checkout request sent (${String(payload.paymentMethod ?? 'edahabia').toUpperCase()})`, {
    txType,
    ...(typeof payload.packId === 'string' ? { packId: payload.packId } : {}),
    ...(typeof payload.plan === 'string' ? { plan: payload.plan } : {}),
    ...(typeof payload.period === 'number' ? { period: payload.period } : {}),
    ...(typeof payload.agencyId === 'string' ? { agencyId: payload.agencyId } : {}),
    ...(typeof payload.orderId === 'string' ? { ref: payload.orderId } : {}),
    returnView: opts?.returnView,
  });
  const res = await apiFetch('/api/payment/create-checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...hints, ...payload }),
  });

  const body = await res.json().catch(() => ({}));
  // apiFetch routes through apiClient, whose parseResponse UNWRAPS the
  // {success, data} envelope — so `body` is either the inner data object
  // (has checkoutUrl) or the full envelope. Accept both shapes.
  const checkout = (
    body && typeof body === 'object' && 'checkoutUrl' in body
      ? body
      : (body as { data?: CreateCheckoutResponse })?.data
  ) as CreateCheckoutResponse | undefined;

  if (!res.ok || !checkout?.checkoutUrl) {
    const errBody = body as { error?: string; details?: string };
    const base = errBody?.error || 'Failed to create the payment session';
    // Surface the gateway's raw answer (details) so the REAL rejection
    // reason is visible in the toast, not just the generic headline.
    const details = errBody?.details ? ` — ${errBody.details.slice(0, 240)}` : '';
    // 0.6.81 — client-side refusal (validation / network / gateway 4xx that
    // never produced a ledger row). Server-side refusals log the same stage
    // with origin 'server'.
    logTx('checkout_failed', `${txType} checkout failed client-side: ${base.slice(0, 200)}`, {
      txType,
      status: 'FAILED',
      ...(typeof payload.packId === 'string' ? { packId: payload.packId } : {}),
      ...(typeof payload.plan === 'string' ? { plan: payload.plan } : {}),
      ...(typeof payload.agencyId === 'string' ? { agencyId: payload.agencyId } : {}),
      httpStatus: res.status,
    }, 'warn');
    throw new Error(`${base}${details}`);
  }

  // Persist BEFORE navigating away — the result page depends on it.
  setPendingCheckout({
    checkoutId: checkout.checkoutId,
    type: checkout.type,
    amount: checkout.amount,
    createdAt: Date.now(),
    returnView: opts?.returnView,
    // 0.6.90 — kept for the success dialog's "verify on Chargily" option.
    checkoutUrl: checkout.checkoutUrl,
  });

  // 0.6.81 — the payer is being handed to the hosted gateway page.
  logTx('redirect_gateway', `${txType} payer sent to the hosted gateway page (checkout ${checkout.checkoutId})`, {
    txType,
    checkoutId: checkout.checkoutId,
    ref: checkout.transactionId || checkout.smsPurchaseId || checkout.orderId,
    amount: checkout.amount,
    currency: checkout.currency,
    method: typeof payload.paymentMethod === 'string' ? String(payload.paymentMethod).toUpperCase() : undefined,
    deepLinkIssued: !!hints.deepLink,
    returnView: opts?.returnView,
  });

  openCheckoutUrl(checkout.checkoutUrl);

  // 0.6.89 — BACKGROUND SETTLEMENT WATCHER. The moment the checkout settles
  // (webhook or the poll fallback inside GET /payment/checkout/:id), the
  // watcher clears the pending marker, closes the desktop in-app payment
  // window and navigates the app STRAIGHT to the view the payment started
  // from (subscription page → shows the ACTIVE subscription) — whatever
  // detour the gateway's return takes.
  // 0.6.90 — the settle step ALSO opens the user-requested success DIALOG
  // (blasti:payment-success): the subscription is already confirmed locally,
  // and the dialog offers the optional "verify on the Chargily platform"
  // (opens the gateway confirmation page in the system browser) plus a
  // return-home button. No automatic browser tabs, no extra steps.
  // Dynamic import: this module and the watcher reference each other (the
  // watcher persists/clears the pending checkout marker), and a static
  // import would create a module-evaluation cycle.
  void import('@/lib/payment-settle-watcher')
    .then((m) => m.startSettleWatcher(checkout, { returnView: opts?.returnView }))
    .catch(() => { /* watcher is an optimization — the result view is the fallback */ });

  return checkout;
}

/**
 * Open the hosted Chargily checkout page.
 *
 * 0.6.84 — Electron desktop: the checkout now opens in a DEDICATED in-app
 * payment window (electronAPI.openPaymentWindow). The main process watches
 * its navigation and, when the gateway returns to the cloud result route,
 * closes it and forwards the blasti:// deep link to the MAIN window — the
 * whole round-trip stays inside BLASTI and the payer never lands on the web
 * app in the system browser. Fallback (old shell without the bridge, or the
 * bridge reports failure): the historic system-browser flow.
 *
 * Regular web: a new tab (keeps the SPA alive so returning is instant).
 * Popup-blocked / embedded shells: full navigation fallback.
 */
export function openCheckoutUrl(url: string): void {
  if (!IN_APP_PAYMENTS_ENABLED) {
    // 0.6.135 — play edition: no external payment page may be opened from
    // the app (Google Play Payments policy: no out-of-app purchase CTAs).
    return;
  }
  if (!url || !/^https?:\/\//i.test(url)) return;
  try {
    const bridge = (window as unknown as {
      electronAPI?: { openPaymentWindow?: (u: string) => Promise<{ ok?: boolean }> };
    }).electronAPI;
    if (typeof bridge?.openPaymentWindow === 'function') {
      bridge.openPaymentWindow(url).then((r) => {
        if (!r || r.ok !== true) {
          // Old/failed shell — historic external-browser flow (deduped at the
          // main-process level since 0.6.84, so no duplicate tabs).
          const win = window.open(url, '_blank', 'noopener,noreferrer');
          if (!win) window.location.href = url;
        }
      }).catch(() => {
        const win = window.open(url, '_blank', 'noopener,noreferrer');
        if (!win) window.location.href = url;
      });
      return;
    }
  } catch { /* no electron bridge — browser/mobile flow below */ }
  const win = window.open(url, '_blank', 'noopener,noreferrer');
  if (!win) {
    // Popup blocked — navigate this tab instead (the SPA reloads on return).
    window.location.href = url;
  }
}

// ─── Public payment settings ( Chargily availability ) ────────────────────

export interface PublicPaymentSettings {
  ccpEnabled: boolean;
  bankEnabled: boolean;
  electronicEnabled: boolean;
  ccpAccount?: string;
  ccpKey?: string;
  bankAccount?: string;
  bankRib?: string;
  bankName?: string;
  ewalletNumber?: string;
  // r21-6 — display-safe transfer details (null until the super admin fills
  // them in; callers fall back to the i18n placeholder instructions).
  ccpHolderName?: string | null;
  ccpAddress?: string | null;
  bankHolderName?: string | null;
  bankAddress?: string | null;
  baridiMobEnabled?: boolean;
  baridiMobNumber?: string | null;
  /** true when the gateway is enabled AND a usable SECRET key is stored */
  chargilyEnabled?: boolean;
  chargilyMode?: 'sandbox' | 'live';
  chargilyMethods?: string[];
}

/** Fetch the public payment settings (manual accounts + Chargily availability). */
export async function fetchPaymentSettings(): Promise<PublicPaymentSettings | null> {
  try {
    const res = await apiFetch('/api/payment-settings');
    if (!res.ok) return null;
    return (await res.json()) as PublicPaymentSettings;
  } catch {
    return null;
  }
}
