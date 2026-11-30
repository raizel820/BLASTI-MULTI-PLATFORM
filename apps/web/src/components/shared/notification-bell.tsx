'use client';

/**
 * NotificationBell — the ONE modern bell trigger, shared by every account
 * type and platform (0.6.131 redesign).
 *
 * Design language (used by the agency/admin AppHeader and the customer
 * navigation so the whole app feels the same):
 *   - soft rounded-2xl glass tile, gradient tint on hover
 *   - spring "pop" count badge with gradient + soft glow
 *   - gentle ring pulse while unread > 0 (rendered BEHIND the badge —
 *     the 0.6.47 layering fix: pulse first, badge z-10 on top)
 *   - 44px touch target, aria-label, whileTap micro-feedback
 *
 * The bell is a pure trigger: what opens (slide-out panel / full page view)
 * is decided by the caller.
 */

import { motion, AnimatePresence } from 'framer-motion';
import { Bell } from 'lucide-react';

export interface NotificationBellProps {
  unreadCount: number;
  onClick: () => void;
  /** Accessible label (localized by the caller) */
  label: string;
  /** 'md' = header tiles (h-10), 'sm' = compact strips (h-9) */
  size?: 'sm' | 'md';
  className?: string;
}

export function NotificationBell({
  unreadCount,
  onClick,
  label,
  size = 'md',
  className = '',
}: NotificationBellProps) {
  const dim = size === 'md' ? 'h-10 w-10' : 'h-9 w-9';
  const iconDim = size === 'md' ? 'h-[18px] w-[18px]' : 'h-4 w-4';
  const badgeDim = size === 'md' ? 'h-5 min-w-5 text-[10px]' : 'h-4 min-w-4 text-[9px]';
  const pulseDim = size === 'md' ? 'h-5 w-5' : 'h-4 w-4';

  return (
    <motion.button
      type="button"
      whileTap={{ scale: 0.92 }}
      whileHover={{ scale: 1.04 }}
      transition={{ type: 'spring', stiffness: 400, damping: 22 }}
      onClick={onClick}
      aria-label={label}
      title={label}
      className={`group relative ${dim} rounded-2xl flex-shrink-0 inline-flex items-center justify-center border border-transparent bg-muted/40 text-muted-foreground transition-[background-color,border-color,color,box-shadow] duration-200 hover:border-emerald-200/70 hover:bg-emerald-50 hover:text-emerald-600 dark:hover:border-emerald-800/50 dark:hover:bg-emerald-900/20 dark:hover:text-emerald-400 ${className}`}
    >
      <span className="relative inline-flex">
        <Bell className={`${iconDim} transition-transform duration-300 group-hover:-rotate-12`} strokeWidth={2.2} />
        {/* Unread glow ring behind the badge (pulse renders FIRST → stays under) */}
        <AnimatePresence>
          {unreadCount > 0 && (
            <>
              <motion.span
                className={`absolute -top-1 -end-1.5 rounded-full bg-emerald-400/70 ${pulseDim}`}
                animate={{ scale: [1, 1.7, 1], opacity: [0.55, 0, 0.55] }}
                transition={{ duration: 2, repeat: Infinity, ease: 'easeInOut' }}
              />
              <motion.span
                initial={{ scale: 0, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                exit={{ scale: 0, opacity: 0 }}
                transition={{ type: 'spring', stiffness: 500, damping: 20 }}
                className={`absolute -top-1 -end-1.5 z-10 inline-flex items-center justify-center rounded-full bg-gradient-to-br from-emerald-500 to-teal-500 px-1 font-bold text-white shadow-md shadow-emerald-500/35 ring-2 ring-background ${badgeDim}`}
              >
                {unreadCount > 99 ? '99+' : unreadCount}
              </motion.span>
            </>
          )}
        </AnimatePresence>
      </span>
    </motion.button>
  );
}
