/**
 * BLASTI app edition (0.6.135) — Google Play policy compliance.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * BLASTI ships the SAME web app in TWO distributions:
 *
 *   'direct'  (default) — the release APK distributed from the website, the
 *              Electron desktop app, and the normal web app. FULL edition:
 *              in-app payments (Chargily checkout, manual receipt upload,
 *              external gateway links) are all available.
 *
 *   'play'    — the Google Play AAB. PLAY edition: every surface that can
 *              START a payment is removed (subscription checkout dialog,
 *              "Subscribe Now" CTAs, SMS-pack purchase, pending hardware
 *              order payment, external checkout links). What stays is
 *              read-only: the subscriptions page, plan lists, subscription
 *              status, invoices, purchase history. Users of the Play edition
 *              pay through the other distributions instead — Google Play's
 *              Payments policy forbids in-app purchase flows for digital
 *              services that lead outside the app.
 *
 * The edition is BAKED AT BUILD TIME: next.config.ts resolves
 * NEXT_PUBLIC_BLASTI_EDITION (env NEXT_PUBLIC_BLASTI_EDITION > BLASTI_EDITION
 * > apps/mobile/.env.production > 'direct') and inlines it here, so the flag
 * compiles to a constant and dead payment code is tree-shaken from the Play
 * bundle. The resolved edition is also written to public/blasti-edition.json;
 * scripts/gradle.js + the server-side builder (app-builds.ts) VERIFY that
 * marker before producing release artifacts — bundleRelease (AAB) refuses to
 * run on a non-play export and assembleRelease (APK) refuses to run on a
 * non-direct export, so the pair can never swap editions.
 */

export type BlastiEdition = 'play' | 'direct';

/** Build-time resolved edition. Anything unknown falls back to 'direct'. */
export const BLASTI_EDITION: BlastiEdition =
  process.env.NEXT_PUBLIC_BLASTI_EDITION === 'play' ? 'play' : 'direct';

/**
 * Master gate for every in-app payment surface. `false` on the Google Play
 * edition — the ONLY distribution where this is false. Read-only subscription
 * UI (plans, status, invoices, history) never consults this flag.
 */
export const IN_APP_PAYMENTS_ENABLED: boolean = BLASTI_EDITION !== 'play';

/**
 * 0.6.171 — Master gate for the SERVER-DELIVERED app-update system (update
 * checks against /api/app-builds/*, pushed `update:available` payloads, APK
 * downloads via the system DownloadManager, delta-patch application).
 *
 * `false` on the Google Play edition ONLY: the Play AAB must NEVER receive
 * push or delta updates from the BLASTI server — Play policies forbid
 * self-updating app code, and the AAB is updated exclusively through the
 * Google Play store. Direct distributions (website APK, desktop, web) keep
 * the full update channel.
 */
export const SERVER_APP_UPDATES_ENABLED: boolean = BLASTI_EDITION !== 'play';

/**
 * Uniform, policy-safe refusal message thrown by guarded payment functions.
 * Deliberately names the OTHER distributions in plain text (no links, no
 * buttons, no URLs) — Google Play forbids CTAs that route users out of the
 * app to pay, not informational text.
 */
export const PAYMENTS_DISABLED_MESSAGE =
  'Payments are not available in this version of the app. To pay for a plan or top up SMS, use the BLASTI web app, the desktop app, or the release APK from the BLASTI website.';

/** Throws when in-app payments are disabled — defense-in-depth for any UI a
 *  future change might add without consulting IN_APP_PAYMENTS_ENABLED. */
export function assertInAppPaymentsAllowed(action: string): void {
  if (!IN_APP_PAYMENTS_ENABLED) {
    throw new Error(`${PAYMENTS_DISABLED_MESSAGE} (blocked: ${action})`);
  }
}
