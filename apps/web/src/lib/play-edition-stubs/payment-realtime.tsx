/**
 * PLAY-EDITION BUILD STUB — swapped in for `@/lib/payment-realtime` by
 * next.config.ts (PLAY_EDITION_ALIASES) when BLASTI_EDITION === 'play'
 * (the Google Play AAB).
 *
 * GOOGLE PLAY POLICY COMPLIANCE — CODE-LEVEL EXCLUSION (follows the 0.6.171
 * pattern: payment code must not EXIST in the Play bundle, not merely be
 * switched off).
 *
 * The REAL module subscribes the app-wide Socket.IO singleton to the Chargily
 * settlement events (payment:completed / payment:failed) and is mounted ONCE
 * from components/shared/client-boot-hardening.tsx on every boot. That is
 * payment plumbing riding the always-mounted boot path — in the Play edition
 * no checkout can ever exist, so this stub ships instead: it renders nothing
 * and never touches the realtime layer. The real module drops out of the
 * module graph entirely. Direct editions (website APK / desktop / web) resolve
 * the real module — this stub is dead code there.
 *
 * Interface-compatible with the real module (named + default export).
 */

export function PaymentRealtimeToasts() {
  return null;
}

export default PaymentRealtimeToasts;
