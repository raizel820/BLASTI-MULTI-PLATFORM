'use client';
import { localizedCurrency, formatAmount } from '@/lib/money';
import type { Language } from '@/i18n';

interface PriceProps {
  amount: number | null | undefined;
  currency?: string | null;
  lang?: Language;            // falls back to 'ar' (app default)
  amountClassName?: string;   // e.g. 'text-2xl font-extrabold'
  currencyClassName?: string; // default: relative smaller + muted
  className?: string;
  suffix?: React.ReactNode;   // e.g. per-month label rendered AFTER the price
  suffixClassName?: string;
}

/**
 * Arabic-first money rendering (0.6.167). Rules:
 *  · wrapper is an inline-flex baseline row with gap — tokens can never
 *    visually merge, and the row inherits the document direction (rtl for
 *    Arabic) so the amount leads the reading order;
 *  · the NUMBER span is dir="ltr" + tabular-nums so digit grouping and the
 *    thousands separators stay intact inside RTL paragraphs;
 *  · the currency span is ALWAYS relatively smaller than the amount
 *    (text-[0.72em]) — fixes "some values with bigger font" inconsistency;
 *  · whitespace-nowrap keeps one price on one line (no bidi re-wrap).
 */
export function Price({ amount, currency, lang = 'ar', amountClassName = 'text-base font-bold', currencyClassName, className, suffix, suffixClassName }: PriceProps) {
  const cur = localizedCurrency(currency, lang);
  return (
    <span className={`inline-flex items-baseline gap-1.5 whitespace-nowrap ${className || ''}`}>
      <span dir="ltr" className={`tabular-nums ${amountClassName}`}>{formatAmount(amount)}</span>
      <span className={currencyClassName || 'text-[0.72em] font-semibold text-muted-foreground'}>{cur}</span>
      {suffix != null && <span className={suffixClassName || 'text-[0.72em] font-medium text-muted-foreground'}>{suffix}</span>}
    </span>
  );
}
