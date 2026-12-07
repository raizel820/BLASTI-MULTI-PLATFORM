import type { Language } from '@/i18n';

/** Localized currency token. DB stores ISO codes ("DZD"); the UI shows the
 * Arabic/ French convention per language (single source of truth — replaces
 * the three ad-hoc variants د.ج / دج / DZD that used to coexist). */
export function localizedCurrency(code?: string | null, lang?: Language): string {
  const c = (code || 'DZD').toUpperCase();
  if (c === 'DZD') {
    if (lang === 'ar') return 'د.ج';
    if (lang === 'fr') return 'DA';
    return 'DZD';
  }
  return c; // unknown codes pass through
}

/** Grouped amount ("96,000") — Latin digits stay an isolated LTR run. */
export function formatAmount(n: number | null | undefined): string {
  return (typeof n === 'number' && Number.isFinite(n) ? n : 0).toLocaleString();
}
