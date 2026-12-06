'use client';

/**
 * CategoryMenuDropdown (0.6.158) — the COMPACT, art-styled category dropdown
 * that replaces the 0.6.157 mega-menu panel.
 * ─────────────────────────────────────────────────────────────────────────────
 * Why: the old 380–420px popover with full-width accent rows was visually
 * heavy, felt clunky, and drifted from the app's visual language. This menu
 * follows the app art style instead:
 *   • small footprint (w-64) with a rounded-2xl soft card, thin border and a
 *     modest shadow — no giant gradient header band;
 *   • compact h-10 rows with a h-7 accent-gradient icon tile, one-line name
 *     and a muted one-line hint — no 11px-tall emoji billboards;
 *   • the SAME shadcn DropdownMenu primitives the rest of the app uses, so
 *     it inherits the familiar scale/fade open animation (smooth by default);
 *   • per-category accent only on the icon tile + hover ring, keeping the
 *     panel calm while still hinting each page's color.
 *
 * Used by the new landing, the classic landing and the category pages.
 */

import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  LayoutGrid,
} from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { CATEGORY_LANDINGS, pick, type LandingLanguage } from './category-content';

export function CategoryMenuDropdown({
  lang,
  label,
  hint,
  onPick,
  activeSlug,
  triggerClassName,
}: {
  lang: LandingLanguage;
  /** Trigger label, already translated. */
  label: string;
  /** One-line muted hint inside the panel, already translated. */
  hint: string;
  /** Called with the chosen category slug. */
  onPick: (slug: string) => void;
  /** Highlight the active category (category pages). */
  activeSlug?: string;
  /** Extra classes on the trigger button (accent chip on category pages). */
  triggerClassName?: string;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          className={`inline-flex min-h-9 items-center gap-1.5 rounded-full px-3 text-sm font-semibold text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${triggerClassName ?? ''}`}
          aria-label={label}
        >
          <LayoutGrid className="h-3.5 w-3.5" aria-hidden />
          <span className="hidden sm:inline">{label}</span>
          <ChevronDown className="h-3.5 w-3.5 opacity-70" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="center"
        sideOffset={8}
        className="w-64 min-w-64 rounded-2xl border-border/60 p-1.5 shadow-xl shadow-emerald-900/5"
      >
        <DropdownMenuLabel className="px-2 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          {hint}
        </DropdownMenuLabel>
        <DropdownMenuSeparator className="my-1" />
        {CATEGORY_LANDINGS.map((cat) => {
          const active = cat.slug === activeSlug;
          return (
            <DropdownMenuItem
              key={cat.slug}
              onClick={() => onPick(cat.slug)}
              className={`group flex cursor-pointer items-center gap-2.5 rounded-xl px-2 py-1.5 focus-visible:outline-none ${
                active ? 'bg-muted' : 'hover:bg-muted/60'
              }`}
            >
              <span
                className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br ${cat.accent.gradient} text-[13px] shadow-sm ${cat.accent.shadow} transition-transform duration-200 group-hover:scale-105`}
                aria-hidden
              >
                {cat.emoji}
              </span>
              <span className="flex min-w-0 flex-col">
                <span className="truncate text-[13px] font-bold leading-tight">
                  {pick(cat.name, lang)}
                </span>
                <span className="truncate text-[10px] text-muted-foreground leading-tight">
                  {pick(cat.menuHint, lang)}
                </span>
              </span>
              <span
                className={`ms-auto shrink-0 ${cat.accent.text} opacity-0 transition-opacity duration-200 group-hover:opacity-100 ${active ? 'opacity-100' : ''}`}
                aria-hidden
              >
                {lang === 'ar' ? <ArrowLeft className="h-3.5 w-3.5" /> : <ArrowRight className="h-3.5 w-3.5" />}
              </span>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
