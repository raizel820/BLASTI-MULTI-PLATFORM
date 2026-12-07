/**
 * entitlement-pubkey.js — EMBEDDED Ed25519 PUBLIC KEY (0.6.166)
 *
 * Half of the offline-entitlement keypair. The PRIVATE half never leaves the
 * cloud API (apps/api/src/lib/entitlements.ts — env ENTITLEMENT_SIGNING_KEY_DER
 * overrides the built-in default; rotating it requires shipping a matching
 * desktop update with the new public key here).
 *
 * The public key is all a tamperer can extract from this app — it only VERIFIES,
 * never signs. Pair: apps/api/src/lib/entitlements.ts ENTITLEMENT_KEY_ID.
 */

'use strict'

/** SPKI DER, base64 — matches the cloud signing key `ed25519-2026-12-a`. */
const PUBLIC_KEY_DER_B64 = 'MCowBQYDK2VwAyEA9s0/33ROWKSD0JIwq6pKgKCOAUzeowZfiuXS7aKX4ys='

const KEY_ID = 'ed25519-2026-12-a'

module.exports = {
  PUBLIC_KEY_DER_B64,
  KEY_ID,
}
