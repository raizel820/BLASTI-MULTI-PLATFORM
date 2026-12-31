'use client';

/**
 * useCachedQuery — instant 0 ms paint from ApiClient GET cache + automatic
 * background refresh on cache invalidation / realtime events.
 *
 * Bridges the gap between ApiClient.peekCache() and ApiClient.subscribeCache()
 * so views never show a blank Skeleton on revisit when cached data exists.
 */

import { useEffect, useState, useCallback, useRef } from 'react';
import { apiClient } from '@/lib/api-client';
import { apiFetch } from '@/lib/api-fetch';

export interface CachedQueryResult<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  refetch: () => Promise<void>;
}

export function useCachedQuery<T = unknown>(
  url: string | null,
  options?: { cacheTtl?: number },
): CachedQueryResult<T> {
  const [data, setData] = useState<T | null>(() => {
    if (!url) return null;
    return (apiClient.peekCache(url)?.data as T) ?? null;
  });
  const [loading, setLoading] = useState<boolean>(() => {
    if (!url) return false;
    return !apiClient.peekCache(url);
  });
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const runFetch = useCallback(async () => {
    const seq = ++seqRef.current;
    if (!url) {
      setData(null);
      setLoading(false);
      setError(null);
      return;
    }
    const cached = apiClient.peekCache(url);
    if (cached) {
      setData(cached.data as T);
      setLoading(false);
    } else {
      setData(null);
      setLoading(true);
    }
    setError(null);
    try {
      const res = await apiFetch(url, options?.cacheTtl !== undefined ? { cacheTtl: options.cacheTtl } : undefined);
      if (seq !== seqRef.current) return;
      if (!res.ok) {
        setError(`HTTP ${res.status}`);
        return;
      }
      const json = (await res.json()) as T;
      if (seq !== seqRef.current) return;
      setData(json);
    } catch (err) {
      if (seq !== seqRef.current) return;
      setError(err instanceof Error ? err.message : 'Request failed');
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [url, options?.cacheTtl]);

  useEffect(() => {
    void runFetch();
  }, [runFetch]);

  // Re-sync automatically when ApiClient revalidates or invalidates this exact path.
  useEffect(() => {
    if (!url) return;
    const bare = url.split('?')[0];
    return apiClient.subscribeCache((keys) => {
      const matched = keys.some((k) => {
        const keyPath = (k.includes(' ') ? k.slice(k.indexOf(' ') + 1) : k).split('?')[0];
        return keyPath === bare;
      });
      if (matched) {
        const fresh = apiClient.peekCache(url);
        if (fresh) setData(fresh.data as T);
      }
    });
  }, [url]);

  return { data, loading, error, refetch: runFetch };
}
