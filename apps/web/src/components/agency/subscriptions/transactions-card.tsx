'use client';

/**
 * 0.6.169 — SUBSCRIPTIONS REBUILD · TransactionsCard.
 *
 * Redesigned payment history: compact rows, status pills, amounts via
 * <Price>, gateway-aware cancel for PENDING rows (same endpoint as before:
 * POST /api/transactions/:id/cancel).
 */

import { useCallback, useState } from 'react';
import { toast } from 'sonner';
import { motion } from 'framer-motion';
import { CircleAlert, ReceiptText, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Price } from '@/components/shared/price';
import { apiFetch } from '@/lib/api-fetch';
import type { TranslationKeys } from '@/i18n';
import { getTransactionStatusTone, type Transaction } from './types';

type T = (key: TranslationKeys, params?: Record<string, string>) => string;

function StatusBadge({ status, t }: { status: string; t: T }) {
  const tone = getTransactionStatusTone(status);
  const map = {
    active: { label: t('approved'), cls: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300' },
    trial: { label: t('approved'), cls: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300' },
    pending: { label: t('pending'), cls: 'bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300' },
    expired: { label: t('rejected'), cls: 'bg-rose-100 text-rose-700 dark:bg-rose-900/50 dark:text-rose-300' },
    inactive: { label: t('statusCanceled'), cls: 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300' },
    other: { label: status, cls: 'bg-muted text-muted-foreground' },
  } as const;
  const m = map[tone];
  return (
    <span className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[10px] font-extrabold ${m.cls}`}>
      {m.label}
    </span>
  );
}

export interface TransactionsCardProps {
  transactions: Transaction[];
  t: T;
  onRefresh: () => void;
}

export function TransactionsCard({ transactions, t, onRefresh }: TransactionsCardProps) {
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);

  const doCancel = useCallback(
    async (id: string) => {
      setCancelling(id);
      try {
        const res = await apiFetch(`/api/transactions/${id}/cancel`, { method: 'POST' });
        if (res.ok) {
          toast.success(t('txCancelSuccess'));
          onRefresh();
        } else {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          toast.error(body.error || t('error'));
        }
      } catch {
        toast.error(t('error'));
      } finally {
        setCancelling(null);
        setConfirmId(null);
      }
    },
    [t, onRefresh],
  );

  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25, delay: 0.1 }}
      className="rounded-3xl border-0 bg-white p-5 shadow-sm dark:bg-gray-900/80"
      aria-label={t('paymentHistory')}
    >
      <div className="mb-3 flex items-center gap-2">
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300">
          <ReceiptText className="h-5 w-5" />
        </span>
        <h2 className="text-base font-extrabold text-foreground">{t('paymentHistory')}</h2>
      </div>

      {transactions.length === 0 ? (
        <p className="rounded-xl bg-muted/40 py-6 text-center text-xs font-medium text-muted-foreground">
          {t('noTransactions')}
        </p>
      ) : (
        <ul className="max-h-96 space-y-2 overflow-y-auto pe-0.5 custom-scrollbar">
          {transactions.map((tx) => {
            const method = tx.method || tx.paymentMethod || '—';
            const pending = tx.status === 'PENDING';
            return (
              <li
                key={tx.id}
                className="flex items-center gap-3 rounded-xl border border-border/60 bg-muted/20 px-3 py-2.5"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-bold text-foreground">
                    {tx.planName || tx.plan}
                    {pending && confirmId === tx.id && (
                      <span className="ms-2 inline-flex items-center gap-1 rounded-full bg-rose-100 px-2 py-px text-[9px] font-bold text-rose-700 dark:bg-rose-900/50 dark:text-rose-300">
                        <CircleAlert className="h-2.5 w-2.5" />
                        {t('txCancelConfirmDesc')}
                      </span>
                    )}
                  </p>
                  <p className="text-[10px] text-muted-foreground">
                    <span dir="ltr">{new Date(tx.createdAt).toLocaleDateString()}</span>
                    <span className="mx-1">·</span>
                    <span className="uppercase">{method}</span>
                  </p>
                </div>
                <Price
                  amount={tx.amountPaid ?? tx.amount}
                  lang="ar"
                  amountClassName="text-xs font-extrabold"
                  className="shrink-0"
                />
                <StatusBadge status={tx.status} t={t} />
                {pending && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={cancelling === tx.id}
                    onClick={() => (confirmId === tx.id ? doCancel(tx.id) : setConfirmId(tx.id))}
                    className="h-8 shrink-0 rounded-lg px-2 text-[10px] font-bold text-rose-600 hover:bg-rose-50 hover:text-rose-700 dark:hover:bg-rose-950/50"
                    aria-label={t('txCancelPayment')}
                  >
                    <X className="h-3.5 w-3.5" />
                    {confirmId === tx.id ? t('confirm') : t('cancel')}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </motion.section>
  );
}
