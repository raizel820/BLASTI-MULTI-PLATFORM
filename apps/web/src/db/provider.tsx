'use client';

/**
 * BLASTI Database Provider
 *
 * Initializes the WatermelonDB database on the client and provides it
 * to all child components via React context. Also starts the periodic
 * sync engine automatically.
 *
 * IMPORTANT: WatermelonDB and its LokiJS adapter use browser-only APIs
 * (IndexedDB, WebWorker, etc.). This provider uses dynamic imports to
 * ensure the database is only loaded on the client, never during SSR.
 */

import { createContext, useContext, useEffect, useState, ReactNode } from 'react';
import type { Database } from '@nozbe/watermelondb';
import { syncEngine } from '@/db/sync';

interface DatabaseContextValue {
  database: Database | null;
  isReady: boolean;
}

const DatabaseContext = createContext<DatabaseContextValue>({
  database: null,
  isReady: false,
});

export function DatabaseProvider({ children }: { children: ReactNode }) {
  const [database, setDatabase] = useState<Database | null>(null);
  const [isReady, setIsReady] = useState(false);

  useEffect(() => {
    // 0.8.30 PERF (ADR-009): Only Capacitor Mobile uses WatermelonDB/LokiJS.
    //  • Plain Web never reads from WatermelonDB (all views use ApiClient cache).
    //  • Electron Desktop ALREADY runs a native SQLite database + sync-service.js
    //    inside local-api (:3080). Running a second LokiJS/IndexedDB database and
    //    sync loop on the Electron renderer UI thread froze navigation during
    //    LokiJS JSON serialization.
    const isCapacitorNative =
      typeof window !== 'undefined' && !!(window as any).Capacitor?.isNativePlatform?.();
    if (!isCapacitorNative) {
      setIsReady(true);
      return;
    }

    let mounted = true;
    let stopPeriodicSync: (() => void) | null = null;

    import('@/db/client-database').then(({ initDatabase }) => {
      if (!mounted) return;
      initDatabase().then((db) => {
        if (!mounted) return;
        setDatabase(db);
        setIsReady(true);
        stopPeriodicSync = syncEngine.startPeriodicSync(db);
      }).catch((err) => {
        console.error('[DatabaseProvider] Failed to initialize WatermelonDB:', err);
      });
    }).catch((err) => {
      console.error('[DatabaseProvider] Failed to import database module:', err);
    });

    return () => {
      mounted = false;
      if (stopPeriodicSync) {
        try { stopPeriodicSync(); } catch { /* ignore */ }
        stopPeriodicSync = null;
      }
    };
  }, []);

  return (
    <DatabaseContext.Provider value={{ database, isReady }}>
      {children}
    </DatabaseContext.Provider>
  );
}

export function useDatabase(): Database | null {
  const { database } = useContext(DatabaseContext);
  return database;
}

export function useDatabaseReady(): boolean {
  const { isReady } = useContext(DatabaseContext);
  return isReady;
}
