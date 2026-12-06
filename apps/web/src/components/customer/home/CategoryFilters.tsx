'use client';

import { motion } from 'framer-motion';
import { Navigation, Stethoscope, Hospital, Scale, Scissors, Tag } from 'lucide-react';
import { useLanguage } from '@/hooks/use-language';
import { useAgencyCategories, type AgencyCategoryRow } from '@/hooks/use-agency-categories';
import type { TranslationKeys } from '@/i18n';

interface CategoryFiltersProps {
  selectedCategory: string;
  onCategoryChange: (category: string) => void;
  categoryCounts: Record<string, number>;
  t: (key: TranslationKeys) => string;
}

/**
 * 0.6.158 — STRICT RULE: every chip comes from the AGENCY CATEGORIES
 * MANAGER dictionary (GET /api/agency-categories via useAgencyCategories) —
 * no hardcoded category arrays. The rail renders: ALL chip first, then EVERY
 * active dictionary row (built-ins + user-created customs) in sortOrder.
 *
 * Built-ins keep their i18n labels + lucide icons (value → label/icon map);
 * custom rows display their localized name (ar → nameAr) and use their
 * dictionary emoji icon (or a generic Tag). Chip values are the DICTIONARY
 * SLUG (uppercased for the existing case-insensitive filter —
 * agency.category.toUpperCase() === selectedCategory keeps working unchanged
 * for built-ins AND customs, since a custom row's slug is its name).
 *
 * 0.6.18 defense-in-depth stays: a legacy hand-typed "Doctor" custom row can
 * never re-duplicate the built-in chip.
 */

/** Built-in dictionary slugs → i18n label + lucide icon (display only). */
const BUILT_IN_CHIP_STYLE: Record<string, { labelKey: TranslationKeys; Icon: React.ElementType }> = {
  DOCTOR: { labelKey: 'catDoctor', Icon: Stethoscope },
  CLINIC: { labelKey: 'catClinic', Icon: Hospital },
  LAW_FIRM: { labelKey: 'catLawFirm', Icon: Scale },
  BARBER: { labelKey: 'catBarber', Icon: Scissors },
};

/** Legacy display names a hand-typed duplicate row must never collide with. */
const BUILT_IN_NAMES = new Set(['doctor', 'clinic', 'law office', 'law firm', 'barber']);

interface Chip {
  id: string;
  value: string;
  label: string;
  icon: React.ElementType;
  emoji?: string;
}

/** Dictionary row → chip (i18n label for built-ins, localized name for customs). */
function chipFromRow(row: AgencyCategoryRow, t: (key: TranslationKeys) => string, lang: string): Chip {
  const value = row.slug.toUpperCase();
  const builtIn = BUILT_IN_CHIP_STYLE[row.slug.toUpperCase()];
  if (builtIn) {
    return { id: row.id, value, label: t(builtIn.labelKey), icon: builtIn.Icon };
  }
  const localized = lang === 'ar' ? (row.nameAr || row.name) : lang === 'fr' ? (row.nameFr || row.name) : row.name;
  return { id: row.id, value, label: localized, icon: Tag, emoji: row.icon || undefined };
}

export function CategoryFilters({
  selectedCategory,
  onCategoryChange,
  categoryCounts,
  t,
}: CategoryFiltersProps) {
  const { lang } = useLanguage();
  const { categories } = useAgencyCategories();

  const chips: Chip[] = [
    { id: 'all', value: 'ALL', label: t('catAll'), icon: Navigation },
    ...categories
      .filter((row) => !(row.isCustom && BUILT_IN_NAMES.has(row.name.trim().toLowerCase())))
      .map((row) => chipFromRow(row, t, lang)),
  ];

  const totalCount = Object.values(categoryCounts).reduce((s, c) => s + c, 0);

  return (
    <div className="flex gap-2 overflow-x-auto pb-3 mb-5 no-scrollbar snap-x snap-mandatory scroll-smooth" style={{ WebkitOverflowScrolling: 'touch' }}>
      {chips.map((cat) => {
        const Icon = cat.icon;
        const isActive = selectedCategory === cat.value;
        const count = cat.value === 'ALL' ? totalCount : categoryCounts[cat.value] || 0;

        return (
          <motion.button
            key={cat.id}
            onClick={() => onCategoryChange(cat.value)}
            layout
            className={`snap-start flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-medium whitespace-nowrap transition-all min-h-9 active:scale-95 relative ${
              isActive
                ? 'bg-gradient-to-r from-emerald-600 to-teal-600 text-white shadow-lg shadow-emerald-500/30'
                : 'bg-white/60 dark:bg-gray-800/60 text-muted-foreground hover:bg-gray-200 dark:hover:bg-gray-700 backdrop-blur-sm border border-gray-200/50 dark:border-gray-700/50'
            }`}
          >
            <motion.span
              initial={false}
              animate={{ scale: isActive ? 1.1 : 1, rotate: isActive ? 10 : 0 }}
              transition={{ type: 'spring', stiffness: 300, damping: 20 }}
            >
              {cat.emoji ? (
                <span className="text-xs leading-none" aria-hidden>{cat.emoji}</span>
              ) : (
                <Icon className="h-3.5 w-3.5" />
              )}
            </motion.span>
            {cat.label}
            {/* Count badge */}
            {count > 0 && (
              <span className={`text-[9px] font-bold min-w-[16px] h-4 px-1 rounded-full flex items-center justify-center ${
                isActive
                  ? 'bg-white/25 text-white'
                  : 'bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400'
              }`}>
                {count > 99 ? '99+' : count}
              </span>
            )}
            {/* Animated selection indicator */}
            {isActive && (
              <motion.div
                layoutId="categoryIndicator"
                className="absolute inset-0 rounded-full bg-gradient-to-r from-emerald-600 to-teal-600 -z-10"
                transition={{ type: 'spring', stiffness: 400, damping: 30 }}
              />
            )}
          </motion.button>
        );
      })}
    </div>
  );
}
