'use client';

/**
 * SectionHeading (0.6.147) — small divider heading used INSIDE merged tabs
 * (Public Apps Settings: "Release & Push" and "Insights" each render two of
 * the former standalone tab components; this marks where one ends and the
 * next begins).
 */

import type { LucideIcon } from 'lucide-react';

export function SectionHeading({ title, icon: Icon }: { title: string; icon?: LucideIcon }) {
  return (
    <div className="flex items-center gap-2 pt-1">
      <h2 className="text-sm font-semibold text-foreground">{title}</h2>
      {Icon && <Icon className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />}
      <div className="h-px flex-1 bg-border" aria-hidden="true" />
    </div>
  );
}
