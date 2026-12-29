'use client';

import { useState, useEffect, useCallback } from 'react';
import { apiFetch } from '@/lib/api-fetch';
import { useLanguage } from '@/hooks/use-language';
import { Button } from '@/components/ui/button';
import { AgencyRatingDisplay } from '@/components/shared/agency-rating-display';
import { Search, TicketCheck, X, RefreshCw, MessageCircle, Star } from 'lucide-react';
import type { TranslationKeys } from '@/i18n';

// ─── Empty agencies state (search / category / no data variants) ────────────
export function EmptyAgenciesState({ searchQuery, hasCategoryFilter, t, onClear, onExplore, onRetry }: {
  searchQuery: string;
  hasCategoryFilter: boolean;
  t: (key: TranslationKeys, params?: Record<string, string>) => string;
  onClear: () => void;
  onExplore: () => void;
  onRetry: () => void;
}) {
  return (
    <div className="flex flex-col items-center justify-center py-10 text-center px-4">
      <div className="flex h-14 w-14 items-center justify-center rounded-xl bg-emerald-50 dark:bg-emerald-900/20 mb-4">
        {searchQuery.trim() ? (
          <Search className="h-6 w-6 text-emerald-500" />
        ) : (
          <TicketCheck className="h-6 w-6 text-emerald-500" />
        )}
      </div>
      {searchQuery.trim() ? (
        <>
          <h3 className="text-base font-bold text-foreground mb-1.5">{t('noSearchResultsTitle')}</h3>
          <p className="text-sm text-muted-foreground leading-relaxed max-w-[300px] mb-4">
            {t('noSearchResultsDesc')}
          </p>
          <div className="flex flex-col sm:flex-row gap-2.5">
            <Button
              variant="outline"
              className="gap-2 min-h-[44px] rounded-xl border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-900/30"
              onClick={onClear}
            >
              <X className="h-4 w-4" />
              {t('clearSearch')}
            </Button>
            <Button
              className="gap-2 min-h-[44px] px-6 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold"
              onClick={onExplore}
            >
              <Search className="h-4 w-4" />
              {t('emptyNoAgenciesAction')}
            </Button>
          </div>
        </>
      ) : hasCategoryFilter ? (
        <>
          <h3 className="text-base font-bold text-foreground mb-1.5">{t('emptyNoAgenciesTitle')}</h3>
          <p className="text-sm text-muted-foreground leading-relaxed max-w-[300px] mb-4">{t('emptyNoAgenciesDesc')}</p>
          <Button
            variant="outline"
            className="gap-2 min-h-[44px] rounded-xl border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-900/30"
            onClick={onClear}
          >
            <X className="h-4 w-4" />
            {t('clearSearch')}
          </Button>
        </>
      ) : (
        <>
          <h3 className="text-base font-bold text-foreground mb-1.5">{t('emptyNoAgenciesTitle')}</h3>
          <p className="text-sm text-muted-foreground leading-relaxed max-w-[300px] mb-4">{t('emptyNoAgenciesDesc')}</p>
          <Button
            className="gap-2 min-h-[44px] px-6 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold"
            onClick={onRetry}
          >
            <RefreshCw className="h-4 w-4" />
            {t('emptyNoAgenciesRetry')}
          </Button>
        </>
      )}
    </div>
  );
}

// ─── Agency Reviews Preview (same endpoint + logic, simplified) ──────────────
export function AgencyReviewsPreview({ agencyId, averageRating, reviewCount }: { agencyId: string; averageRating?: number; reviewCount?: number }) {
  const { t, lang } = useLanguage();
  const [reviews, setReviews] = useState<Array<{
    id: string;
    rating: number;
    comment: string | null;
    createdAt: string;
    user: { fullName: string; avatarUrl?: string };
  }>>([]);
  const [loading, setLoading] = useState(true);
  const [showAll, setShowAll] = useState(false);

  const fetchReviews = useCallback(async () => {
    try {
      const res = await apiFetch(`/api/reviews?agencyId=${encodeURIComponent(agencyId)}&limit=5`);
      if (res.ok) {
        const data = await res.json();
        setReviews(data.reviews ?? []);
      }
    } catch { /* silent */ }
    finally { setLoading(false); }
  }, [agencyId]);

  useEffect(() => {
    fetchReviews();
  }, [fetchReviews]);

  if (loading) {
    return (
      <div className="mt-4 pt-4 border-t border-border">
        <div className="flex items-center gap-2 mb-3">
          <div className="h-4 w-4 bg-muted rounded animate-pulse" />
          <div className="h-4 w-24 bg-muted rounded animate-pulse" />
        </div>
        <div className="space-y-2">
          {[1, 2].map((i) => (
            <div key={i} className="h-16 bg-muted/50 rounded-xl animate-pulse" />
          ))}
        </div>
      </div>
    );
  }

  if (reviews.length === 0) {
    return (
      <div className="mt-4 pt-4 border-t border-border">
        <div className="flex items-center gap-2 mb-3">
          <MessageCircle className="h-4 w-4 text-amber-500" />
          <h3 className="text-sm font-semibold text-foreground">{t('customerReviews')}</h3>
        </div>
        <div className="text-center py-5">
          <div className="h-10 w-10 rounded-full bg-amber-50 dark:bg-amber-900/20 flex items-center justify-center mx-auto mb-2">
            <Star className="h-5 w-5 text-amber-300 dark:text-amber-700" />
          </div>
          <p className="text-sm text-muted-foreground">{t('noReviewsYet')}</p>
          <p className="text-xs text-muted-foreground mt-0.5">{t('beFirstToReview')}</p>
        </div>
      </div>
    );
  }

  const displayReviews = showAll ? reviews : reviews.slice(0, 3);

  return (
    <div className="mt-4 pt-4 border-t border-border">
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <MessageCircle className="h-4 w-4 text-amber-500" />
          <h3 className="text-sm font-semibold text-foreground">{t('customerReviews')}</h3>
        </div>
        <AgencyRatingDisplay
          averageRating={averageRating ?? 0}
          totalCount={reviewCount ?? reviews.length}
          compact
          size="sm"
        />
      </div>

      <div className="space-y-2">
        {displayReviews.map((review) => {
          // Fresh-account safety: a review row can arrive with the user
          // relation absent (deleted user / partial sync payload). Guard
          // instead of crashing on null.split.
          const reviewerName: string = review.user?.fullName || 'Customer';
          return (
            <div
              key={review.id}
              className="flex items-start gap-2.5 p-2.5 rounded-xl bg-muted/40"
            >
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs font-semibold text-foreground">{reviewerName}</span>
                  <div className="flex gap-0.5">
                    {[1, 2, 3, 4, 5].map((star) => (
                      <Star
                        key={star}
                        className={`h-2.5 w-2.5 ${
                          star <= review.rating
                            ? 'fill-amber-400 text-amber-400'
                            : 'fill-gray-200 text-gray-200 dark:fill-gray-600 dark:text-gray-600'
                        }`}
                      />
                    ))}
                  </div>
                </div>
                {review.comment && (
                  <p className="text-xs text-muted-foreground mt-0.5 line-clamp-2">{review.comment}</p>
                )}
                <span className="text-[10px] text-muted-foreground/70">
                  {new Date(review.createdAt).toLocaleDateString(
                    lang === 'ar' ? 'ar-DZ' : lang === 'fr' ? 'fr-DZ' : 'en-US',
                    { month: 'short', day: 'numeric' }
                  )}
                </span>
              </div>
            </div>
          );
        })}
      </div>

      {reviews.length > 3 && (
        <Button
          variant="ghost"
          size="sm"
          className="w-full mt-2 text-xs text-emerald-600 dark:text-emerald-400 hover:text-emerald-700"
          onClick={() => setShowAll(!showAll)}
        >
          {showAll ? t('showLess' as TranslationKeys) : `${t('seeAllReviews')} (${reviews.length})`}
        </Button>
      )}
    </div>
  );
}
