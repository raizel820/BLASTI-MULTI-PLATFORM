/**
 * PLAY-EDITION BUILD STUB — swapped in for `@/lib/payment-return-view` by
 * next.config.ts (PLAY_EDITION_ALIASES) when BLASTI_EDITION === 'play'
 * (the Google Play AAB).
 *
 * GOOGLE PLAY POLICY COMPLIANCE — CODE-LEVEL EXCLUSION (follows the 0.6.171
 * pattern). Both real consumers (payment-result.tsx, payment-settle-watcher.ts)
 * are themselves stubbed in the Play build, so the real module is already
 * unreachable there; aliasing it anyway keeps the exclusion EXPLICIT and
 * future-proof — a new importer can never silently resurrect the real
 * payment-return code into the Play bundle graph.
 *
 * The stubs answer like the real module would on a platform where no checkout
 * can ever exist: nothing is a valid payment return view, and the resolve
 * fallback degenerates to the role's home view. No imports from the real
 * module graph (same style as the sibling stubs).
 */

export function isValidPaymentReturnView(
  _view: string | undefined,
  _role: string | undefined,
): boolean {
  return false;
}

export function resolvePaymentReturnView(
  _returnView: string | undefined,
  role: string | undefined,
  _type: string | undefined,
): string {
  if (role === 'AGENCY_OWNER' || role === 'AGENCY_STAFF') return 'agency-dashboard';
  if (role === 'SUPER_ADMIN') return 'admin-dashboard';
  if (role === 'CUSTOMER') return 'customer-home';
  return 'landing';
}
