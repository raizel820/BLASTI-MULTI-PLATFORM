'use client';

/**
 * TAB 1 — Installers (live storage tracker).
 *
 * Reads the app-versions bucket DIRECTLY (GET /api/app-versions/storage-files
 * re-walks the disk on every call): every installer file on the server is one
 * row — two uploads with the IDENTICAL original filename stay two distinct
 * rows, distinguished by push time (file mtime) + exact storage key.
 *
 * - Manual Refresh (spin animation) + 30s auto-refresh (interval cleared on unmount)
 * - Platform filter chips with per-platform counts
 * - EXACT active identity: isPublished AND byte-exact fileSize match
 * - Upload dialog: drag&drop, client-side platform/version detection from the
 *   filename (editable), versionCode, EN/AR/FR release notes, mandatory switch,
 *   real XHR upload progress, 409-tolerant version-ensure step.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '@/lib/api-fetch';
import {
  detectInstallerMeta,
  ensureAppVersionRecord,
  uploadInstallerBinary,
  INSTALLER_PLATFORMS,
  isValidSemver,
  type InstallerPlatform,
} from '@/lib/admin-upload';
import { useLanguage } from '@/hooks/use-language';
import { toast } from 'sonner';
import { motion } from 'framer-motion';
import {
  RefreshCw,
  Upload,
  Package,
  PackageOpen,
  CheckCircle2,
  Link2,
  Loader2,
  FileArchive,
  AlertTriangle,
  Inbox,
  ArrowDown,
  ArrowUp,
  SlidersHorizontal,
  Smartphone,
  Monitor,
  Download,
  ShieldCheck,
  Search,
  Copy,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Checkbox } from '@/components/ui/checkbox';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  formatFileSize,
  formatPushedAt,
  isActiveInstaller,
  platformIcon,
  platformLabel,
  isDeltaRelated,
  matchesArtifactCategory,
  ARTIFACT_CATEGORIES,
  compareDiskFiles,
  storageSubpathOf,
  isGooglePlayArtifact,
  signingBadgeOf,
  type ArtifactCategory,
  type InstallerDiskFile,
  type InstallerSortKey,
  type InstallerSortDir,
} from './shared';
import { NotesInput, type NotesValue } from './notes-input';
import { downloadAdminStorageFile, downloadAdminStorageBatch } from '@/lib/admin-download';

const AUTO_REFRESH_MS = 30_000;

// ── 0.6.50 — persisted view preferences (hide-delta + sort) ────────────────
// The Installers tab lists EVERY file in the bucket; the admin usually cares
// about the regular installers, so delta patches + blockmap/asar refs start
// HIDDEN and the preference (together with the sort choice) survives
// navigation across the session. Guarded for the prerender pass.
const VIEW_PREFS_KEY = 'blasti-installer-view-prefs-v1';

interface InstallerViewPrefs {
  hideDelta: boolean;
  sortKey: InstallerSortKey;
  sortDir: InstallerSortDir;
}

const DEFAULT_VIEW_PREFS: InstallerViewPrefs = {
  hideDelta: true,
  sortKey: 'time',
  sortDir: 'desc',
};

function loadViewPrefs(): InstallerViewPrefs {
  if (typeof window === 'undefined') return DEFAULT_VIEW_PREFS;
  try {
    const raw = window.localStorage.getItem(VIEW_PREFS_KEY);
    if (!raw) return DEFAULT_VIEW_PREFS;
    const parsed = JSON.parse(raw) as Partial<InstallerViewPrefs>;
    const keys: InstallerSortKey[] = ['time', 'name', 'size', 'version'];
    return {
      hideDelta: typeof parsed.hideDelta === 'boolean' ? parsed.hideDelta : DEFAULT_VIEW_PREFS.hideDelta,
      sortKey: keys.includes(parsed.sortKey as InstallerSortKey) ? (parsed.sortKey as InstallerSortKey) : DEFAULT_VIEW_PREFS.sortKey,
      sortDir: parsed.sortDir === 'asc' || parsed.sortDir === 'desc' ? parsed.sortDir : DEFAULT_VIEW_PREFS.sortDir,
    };
  } catch {
    return DEFAULT_VIEW_PREFS;
  }
}

function saveViewPrefs(prefs: InstallerViewPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(VIEW_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* quota/private mode — view prefs are best-effort */
  }
}

/**
 * File-type bucket for the type filter — the extension the admin thinks in:
 * apk / exe / msi / dmg / pkg / appimage / deb / rpm / snap / zip / yml /
 * blockmap / patch / asar / outref / bin / other. Multi-part artifacts
 * collapse sensibly ("*.exe.blockmap" → blockmap, "*.tar.gz" → gz).
 */
function fileTypeOf(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.blockmap')) return 'blockmap';
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
  if (!ext) return 'other';
  if (ext === 'yaml') return 'yml';
  return ext;
}

interface UploadForm {
  platform: InstallerPlatform;
  version: string;
  versionCode: string;
  notes: NotesValue;
  isMandatory: boolean;
}

const EMPTY_FORM: UploadForm = {
  platform: 'android',
  version: '',
  versionCode: '0',
  notes: { en: '', ar: '', fr: '' },
  isMandatory: false,
};

export function InstallersTab() {
  const { t, lang } = useLanguage();

  // ── Listing state ──
  const [files, setFiles] = useState<InstallerDiskFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<string>('all');
  const [typeFilter, setTypeFilter] = useState<string>('all');
  // 0.6.59 — artifact-category filter (android/desktop × installer/delta/ref)
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');

  // ── 0.6.50 — view prefs: hide delta-related files + sort order ──
  const [hideDelta, setHideDelta] = useState<boolean>(() => loadViewPrefs().hideDelta);
  const [sortKey, setSortKey] = useState<InstallerSortKey>(() => loadViewPrefs().sortKey);
  const [sortDir, setSortDir] = useState<InstallerSortDir>(() => loadViewPrefs().sortDir);
  const updatePrefs = useCallback((patch: Partial<InstallerViewPrefs>) => {
    const next = { hideDelta, sortKey, sortDir, ...patch };
    if (patch.hideDelta !== undefined) setHideDelta(patch.hideDelta);
    if (patch.sortKey !== undefined) setSortKey(patch.sortKey);
    if (patch.sortDir !== undefined) setSortDir(patch.sortDir);
    saveViewPrefs(next);
  }, [hideDelta, sortKey, sortDir]);

  // ── Activate state ──
  const [activatingKey, setActivatingKey] = useState<string | null>(null);
  const [confirmFile, setConfirmFile] = useState<InstallerDiskFile | null>(null);

  // ── 0.6.147 — multi-select batch download + per-file download + AAB convert ──
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchDownloading, setBatchDownloading] = useState(false);
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null);

  // ── 0.6.160 — per-installer signature verification ──
  const [verifyingVersionId, setVerifyingVersionId] = useState<string | null>(null);

  // ── Upload dialog state ──
  const [uploadOpen, setUploadOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [form, setForm] = useState<UploadForm>(EMPTY_FORM);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // ── Data ──
  const fetchFiles = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    try {
      const res = await apiFetch('/api/app-versions/storage-files');
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        setFiles(data.files || []);
        setError(null);
        // Prune stale selections (files deleted elsewhere keep the batch
        // download honest — the server would reject their paths).
        setSelected((prev) => {
          if (prev.size === 0) return prev;
          const live = new Set((data.files || []).map((f: { storageKey: string }) => f.storageKey));
          const next = new Set([...prev].filter((k) => live.has(k)));
          return next.size === prev.size ? prev : next;
        });
      } else {
        setError(data?.error || `HTTP ${res.status}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    fetchFiles();
    const interval = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (uploadOpen || activatingKey || batchDownloading || downloadingKey) return;
      fetchFiles(true);
    }, AUTO_REFRESH_MS);
    return () => clearInterval(interval);
  }, [fetchFiles, uploadOpen, activatingKey, batchDownloading, downloadingKey]);

  // 0.6.160 — verify ONE installer's signature with the server-side gate and
  // stamp the result (signStatus + key) onto its row — the Installers-tab
  // "Verify" button. Declared after fetchFiles (same useCallback ordering).
  const verifyInstallerSignature = useCallback(async (file: InstallerDiskFile) => {
    const versionId = file.version?.id;
    if (!versionId || verifyingVersionId) return;
    setVerifyingVersionId(versionId);
    try {
      const res = await apiFetch('/api/app-builds/verify-installer-signature', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appVersionId: versionId }),
        timeout: 60_000,
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        const status = String(data.status ?? '');
        const reason = typeof data.result?.reason === 'string' ? data.result.reason : '';
        if (status === 'signed') {
          toast.success(t('signVerifyOk'), { description: reason || undefined });
        } else if (status === 'mismatch' || status === 'unsigned') {
          toast.error(`${t('signVerifyFailed')}: ${status}`, { description: reason || undefined });
        } else {
          toast.warning(`${t('signVerifyDone')}: ${status}`, { description: reason || undefined });
        }
        await fetchFiles(true);
      } else {
        toast.error(`${t('signVerifyFailed')}: ${data?.error ?? res.status}`);
      }
    } catch (err) {
      toast.error(`${t('signVerifyFailed')}: ${err instanceof Error ? err.message : err}`);
    } finally {
      setVerifyingVersionId(null);
    }
  }, [verifyingVersionId, fetchFiles, t]);

  // ── 0.6.59 — category filter applied FIRST: picking a delta/ref category
  // deliberately OVERRIDES the "hide delta files" checkbox (the admin asked
  // to see exactly those rows); otherwise the hide-delta view is preserved.
  const baseFiles = useMemo(() => {
    let list = files;
    if (categoryFilter !== 'all') {
      list = list.filter((f) => matchesArtifactCategory(f, categoryFilter as ArtifactCategory));
    } else if (hideDelta) {
      list = list.filter((f) => !isDeltaRelated(f));
    }
    const q = searchQuery.trim().toLowerCase();
    if (q) {
      list = list.filter((f) =>
        f.name.toLowerCase().includes(q) ||
        f.storageKey.toLowerCase().includes(q) ||
        (f.parsed?.version || '').toLowerCase().includes(q) ||
        (f.version?.version || '').toLowerCase().includes(q),
      );
    }
    return list;
  }, [files, hideDelta, categoryFilter, searchQuery]);
  const hiddenDeltaCount = useMemo(
    () => (hideDelta ? files.filter((f) => isDeltaRelated(f)).length : 0),
    [files, hideDelta],
  );

  // Honest per-category totals — computed from the FULL file list, never
  // affected by the hide-delta checkbox or the other filters.
  const categoryCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const cat of ARTIFACT_CATEGORIES) counts.set(cat, 0);
    for (const f of files) {
      for (const cat of ARTIFACT_CATEGORIES) {
        if (matchesArtifactCategory(f, cat)) counts.set(cat, (counts.get(cat) ?? 0) + 1);
      }
    }
    return counts;
  }, [files]);

  // ── Grouping: one group per platform present, rows sorted by the view sort ──
  const groups = useMemo(() => {
    const byPlatform = new Map<string, InstallerDiskFile[]>();
    for (const f of baseFiles) {
      const key = f.platform || f.parsed?.platform || '';
      const list = byPlatform.get(key) || [];
      list.push(f);
      byPlatform.set(key, list);
    }
    const cmp = compareDiskFiles(sortKey, sortDir);
    return Array.from(byPlatform.entries())
      .map(([platform, rows]) => ({
        platform,
        rows: rows.sort(cmp),
      }))
      .sort((a, b) => b.rows.length - a.rows.length);
  }, [baseFiles, sortKey, sortDir]);

  const visibleGroups = useMemo(
    () => (filter === 'all' ? groups : groups.filter((g) => g.platform === filter)),
    [groups, filter],
  );

  // ── File-type filter (apk / exe / bin / asar / patch / …) ──
  // Type options derive from the VISIBLE base (delta-hidden when checked) so
  // the counts stay honest; the platform groups keep their shape and only
  // their ROWS narrow — an empty group disappears instead of showing an
  // empty table.
  const typeOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const f of baseFiles) {
      const type = fileTypeOf(f.name);
      counts.set(type, (counts.get(type) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([type, count]) => ({ type, count }));
  }, [baseFiles]);

  const typeVisibleGroups = useMemo(() => {
    if (typeFilter === 'all') return visibleGroups;
    return visibleGroups
      .map((g) => ({ ...g, rows: g.rows.filter((f) => fileTypeOf(f.name) === typeFilter) }))
      .filter((g) => g.rows.length > 0);
  }, [visibleGroups, typeFilter]);

  const visibleFileCount = useMemo(
    () => typeVisibleGroups.reduce((n, g) => n + g.rows.length, 0),
    [typeVisibleGroups],
  );

  // Currently active file per platform (EXACT identity) — used to decide
  // whether activating a row needs an overwrite confirmation.
  const activeByPlatform = useMemo(() => {
    const map = new Map<string, InstallerDiskFile>();
    for (const f of files) {
      const key = f.platform || f.parsed?.platform || '';
      if (isActiveInstaller(f) && !map.has(key)) map.set(key, f);
    }
    return map;
  }, [files]);

  // ── Activate ──
  const doActivate = useCallback(
    async (file: InstallerDiskFile) => {
      setActivatingKey(file.storageKey);
      try {
        const res = await apiFetch('/api/app-versions/activate-file', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ storagePath: file.storageKey }),
        });
        const data = await res.json().catch(() => null);
        if (res.ok && data?.success) {
          toast.success(t('publicAppActivateDone'));
          await fetchFiles(true);
        } else {
          toast.error(t('publicAppActivateFailed'), {
            description: data?.error || `HTTP ${res.status}`,
          });
        }
      } catch (err) {
        toast.error(t('publicAppActivateFailed'), {
          description: err instanceof Error ? err.message : undefined,
        });
      } finally {
        setActivatingKey(null);
        setConfirmFile(null);
      }
    },
    [fetchFiles, t],
  );

  const requestActivate = useCallback(
    (file: InstallerDiskFile) => {
      const key = file.platform || file.parsed?.platform || '';
      const currentActive = activeByPlatform.get(key);
      // Confirm only when OVERWRITING a different active installer.
      if (currentActive && currentActive.storageKey !== file.storageKey) {
        setConfirmFile(file);
      } else {
        void doActivate(file);
      }
    },
    [activeByPlatform, doActivate],
  );

  // ── 0.6.147 — single + batch download + selection helpers ──
  const toggleSelected = useCallback((key: string, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const toggleGroup = useCallback((rows: InstallerDiskFile[], checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const r of rows) {
        if (checked) next.add(r.storageKey);
        else next.delete(r.storageKey);
      }
      return next;
    });
  }, []);

  const clearSelection = useCallback(() => setSelected(new Set()), []);

  const visibleKeys = useMemo(() => {
    const s = new Set<string>();
    for (const g of typeVisibleGroups) for (const r of g.rows) s.add(r.storageKey);
    return s;
  }, [typeVisibleGroups]);
  const hiddenSelectedCount = useMemo(
    () => [...selected].filter((k) => !visibleKeys.has(k)).length,
    [selected, visibleKeys],
  );

  const copyStorageKey = useCallback(async (storageKey: string) => {
    try {
      await navigator.clipboard.writeText(`app-versions/${storageKey}`);
      toast.success(t('storageCopied'));
    } catch { /* clipboard unavailable */ }
  }, [t]);

  const doDownload = useCallback(
    async (file: InstallerDiskFile) => {
      setDownloadingKey(file.storageKey);
      try {
        const res = await downloadAdminStorageFile(`app-versions/${file.storageKey}`, file.name);
        if (res.ok) {
          toast.success(t('publicAppDownloadDone'), { description: res.filename });
        } else {
          toast.error(t('publicAppDownloadFailed'), { description: res.error || `HTTP ${res.status}` });
        }
      } catch (err) {
        toast.error(t('publicAppDownloadFailed'), { description: err instanceof Error ? err.message : undefined });
      } finally {
        setDownloadingKey(null);
      }
    },
    [t],
  );

  const doDownloadSelected = useCallback(async () => {
    if (selected.size === 0) return;
    setBatchDownloading(true);
    try {
      const paths = [...selected].map((key) => `app-versions/${key}`);
      const res = await downloadAdminStorageBatch(paths);
      if (res.ok) {
        toast.success(t('publicAppDownloadBatchDone'), { description: `${selected.size} · ${res.filename}` });
        clearSelection();
      } else {
        toast.error(t('publicAppDownloadBatchFailed'), { description: res.error || `HTTP ${res.status}` });
      }
    } catch (err) {
      toast.error(t('publicAppDownloadBatchFailed'), { description: err instanceof Error ? err.message : undefined });
    } finally {
      setBatchDownloading(false);
    }
  }, [selected, clearSelection, t]);

  // ── Upload flow ──
  const openUpload = useCallback(() => {
    setUploadFile(null);
    setForm(EMPTY_FORM);
    setUploadProgress(0);
    setUploading(false);
    setDragOver(false);
    setUploadOpen(true);
  }, []);

  const acceptFile = useCallback((file: File) => {
    setUploadFile(file);
    setUploadProgress(0);
    const detected = detectInstallerMeta(file.name);
    setForm((prev) => ({
      ...prev,
      platform: detected.platform || prev.platform,
      version: detected.version || prev.version,
    }));
  }, []);

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setDragOver(false);
      const dropped = e.dataTransfer.files?.[0];
      if (dropped) acceptFile(dropped);
    },
    [acceptFile],
  );

  const canUpload =
    !!uploadFile &&
    form.version.trim().length > 0 &&
    isValidSemver(form.version) &&
    INSTALLER_PLATFORMS.includes(form.platform) &&
    !uploading;

  const submitUpload = useCallback(async () => {
    if (!uploadFile || !canUpload) {
      if (uploadFile && !isValidSemver(form.version)) {
        toast.error(t('publicAppUploadMissingFields'));
      }
      return;
    }

    setUploading(true);
    setUploadProgress(0);

    try {
      // Step 1 — ensure the AppVersion record exists (409 = already there).
      const ensured = await ensureAppVersionRecord({
        platform: form.platform,
        version: form.version.trim(),
        versionCode: parseInt(form.versionCode, 10) || 0,
        releaseNotes: form.notes.en,
        releaseNotesAr: form.notes.ar,
        releaseNotesFr: form.notes.fr,
        isMandatory: form.isMandatory,
      });
      if (!ensured.ok) {
        toast.error(t('publicAppUploadFailed'), { description: ensured.error });
        setUploading(false);
        return;
      }

      // Step 2 — upload the binary with real progress.
      const uploaded = await uploadInstallerBinary({
        file: uploadFile,
        platform: form.platform,
        version: form.version.trim(),
        versionCode: parseInt(form.versionCode, 10) || 0,
        releaseNotes: form.notes.en,
        isMandatory: form.isMandatory,
        onProgress: (p) => setUploadProgress(p),
      });
      if (!uploaded.ok) {
        toast.error(t('publicAppUploadFailed'), { description: uploaded.error });
        setUploading(false);
        return;
      }

      toast.success(t('publicAppUploadDone'));
      setUploadOpen(false);
      // Auto-switch the filter so the new row is immediately visible.
      setFilter(form.platform);
      await fetchFiles(true);
    } finally {
      setUploading(false);
    }
  }, [uploadFile, canUpload, form, fetchFiles, t]);

  // ── Render ──
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1.5">
            <CardTitle className="flex items-center gap-2 text-base">
              <Package className="h-4 w-4 text-primary" />
              {t('publicAppInstallersTitle')}
            </CardTitle>
            <CardDescription className="text-xs">{t('publicAppInstallersDesc')}</CardDescription>
          </div>
          <div className="flex items-center gap-2 w-full sm:w-auto">
            <Button
              variant="outline"
              size="sm"
              className="h-9 flex-1 sm:flex-none"
              onClick={() => fetchFiles(true)}
              disabled={refreshing || loading}
              aria-label={t('publicAppRefresh')}
            >
              <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
              {t('publicAppRefresh')}
            </Button>
            <Button size="sm" className="h-9 flex-1 sm:flex-none" onClick={openUpload}>
              <Upload className="h-4 w-4" />
              {t('publicAppUploadInstaller')}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* Filter chips — All + every platform present, with counts */}
          {!loading && files.length > 0 && (
            <div className="space-y-2">
              <div className="relative max-w-md">
                <Search className="absolute start-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
                <Input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t('search')}
                  className="ps-8 pe-8 h-9 text-xs"
                  aria-label={t('search')}
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    aria-label={t('publicAppFilterClear')}
                    className="absolute end-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('publicAppFilterPlatform')}>
                <Button
                  size="sm"
                  variant={filter === 'all' ? 'default' : 'outline'}
                  className="h-8 rounded-full px-3 text-xs"
                  onClick={() => setFilter('all')}
                >
                  {t('publicAppFilterAll')}
                  <Badge variant="secondary" className="ms-1.5 h-4 px-1.5 text-[10px] rounded-full">
                    {baseFiles.length}
                  </Badge>
                </Button>
                {groups.map((g) => {
                  const Icon = platformIcon(g.platform);
                  return (
                    <Button
                      key={g.platform || 'unknown'}
                      size="sm"
                      variant={filter === g.platform ? 'default' : 'outline'}
                      className="h-8 rounded-full px-3 text-xs"
                      onClick={() => setFilter(g.platform)}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      {platformLabel(g.platform, lang)}
                      <Badge variant="secondary" className="ms-1.5 h-4 px-1.5 text-[10px] rounded-full">
                        {g.rows.length}
                      </Badge>
                    </Button>
                  );
                })}
              </div>

              {/* 0.6.59 — Artifact-category filter: the six update-artifact
                  families (android/desktop × installer/delta/ref files). */}
              <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('publicAppFilterCategory')}>
                <Button
                  size="sm"
                  variant={categoryFilter === 'all' ? 'default' : 'outline'}
                  className="h-8 rounded-full px-3 text-xs"
                  onClick={() => setCategoryFilter('all')}
                >
                  {t('publicAppFilterAllCategories')}
                </Button>
                {ARTIFACT_CATEGORIES.map((cat) => {
                  const count = categoryCounts.get(cat) ?? 0;
                  const CatIcon = cat.startsWith('android') ? Smartphone : Monitor;
                  return (
                    <Button
                      key={cat}
                      size="sm"
                      variant={categoryFilter === cat ? 'default' : 'outline'}
                      className="h-8 rounded-full px-3 text-xs"
                      onClick={() => setCategoryFilter(cat)}
                    >
                      <CatIcon className="h-3.5 w-3.5" />
                      {t(`publicAppCat_${cat.replace('-', '_')}` as Parameters<typeof t>[0])}
                      {count > 0 && (
                        <Badge variant="secondary" className="ms-1.5 h-4 px-1.5 text-[10px] rounded-full">
                          {count}
                        </Badge>
                      )}
                    </Button>
                  );
                })}
              </div>

              {/* File-type filter + 0.6.50 view controls (hide delta / sort) */}
              <div className="flex flex-wrap items-center gap-2">
                <Select value={typeFilter} onValueChange={setTypeFilter}>
                  <SelectTrigger
                    className="h-8 w-full sm:w-56 text-xs rounded-full"
                    aria-label={t('publicAppFilterType')}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">
                      <span className="flex items-center justify-between gap-2 w-full">
                        <span>{t('publicAppFilterAllTypes')}</span>
                        <Badge variant="secondary" className="h-4 px-1.5 text-[10px] rounded-full">
                          {baseFiles.length}
                        </Badge>
                      </span>
                    </SelectItem>
                    {typeOptions.map(({ type, count }) => (
                      <SelectItem key={type} value={type}>
                        <span className="flex items-center justify-between gap-2 w-full">
                          <span className="font-mono" dir="ltr">.{type}</span>
                          <Badge variant="secondary" className="h-4 px-1.5 text-[10px] rounded-full">
                            {count}
                          </Badge>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {typeFilter !== 'all' && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-8 rounded-full px-3 text-xs"
                    onClick={() => setTypeFilter('all')}
                  >
                    {t('publicAppFilterClear')}
                  </Button>
                )}

                {/* 0.6.50 — hide delta-update files (patches + blockmap/asar refs):
                    checked by default so the view shows regular installers only. */}
                <label className="flex items-center gap-2 h-8 px-3 rounded-full border bg-background text-xs cursor-pointer select-none hover:bg-muted/50">
                  <Checkbox
                    checked={hideDelta}
                    onCheckedChange={(v) => updatePrefs({ hideDelta: v === true })}
                    className="h-3.5 w-3.5"
                    aria-label={t('publicAppHideDelta')}
                  />
                  <span>{t('publicAppHideDelta')}</span>
                  {hideDelta && hiddenDeltaCount > 0 && (
                    <Badge variant="secondary" className="h-4 px-1.5 text-[10px] rounded-full">
                      {hiddenDeltaCount}
                    </Badge>
                  )}
                </label>

                {/* 0.6.50 — sort control: version / name / time / size + direction */}
                <div className="flex items-center gap-1.5 ms-auto">
                  <SlidersHorizontal className="h-3.5 w-3.5 text-muted-foreground shrink-0" aria-hidden="true" />
                  <Select
                    value={sortKey}
                    onValueChange={(v) => updatePrefs({ sortKey: v as InstallerSortKey })}
                  >
                    <SelectTrigger
                      className="h-8 w-32 sm:w-36 text-xs rounded-full"
                      aria-label={t('publicAppSortBy')}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="time">{t('publicAppSortTime')}</SelectItem>
                      <SelectItem value="name">{t('publicAppSortName')}</SelectItem>
                      <SelectItem value="size">{t('publicAppSortSize')}</SelectItem>
                      <SelectItem value="version">{t('publicAppSortVersion')}</SelectItem>
                    </SelectContent>
                  </Select>
                  <Button
                    variant="outline"
                    size="icon"
                    className="h-8 w-8 rounded-full shrink-0"
                    onClick={() => updatePrefs({ sortDir: sortDir === 'asc' ? 'desc' : 'asc' })}
                    aria-label={sortDir === 'asc' ? t('publicAppSortAsc') : t('publicAppSortDesc')}
                    title={sortDir === 'asc' ? t('publicAppSortAsc') : t('publicAppSortDesc')}
                  >
                    {sortDir === 'asc' ? <ArrowUp className="h-3.5 w-3.5" /> : <ArrowDown className="h-3.5 w-3.5" />}
                  </Button>
                </div>
              </div>
            </div>
          )}

          {/* 0.6.147 — multi-select batch download bar (appears when rows are selected) */}
          {!loading && selected.size > 0 && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2">
              <Badge variant="secondary" className="rounded-full">{selected.size}</Badge>
              <span className="text-xs text-muted-foreground">
                {t('publicAppSelectedCount')}
                {hiddenSelectedCount > 0 && (
                  <span className="ms-1 text-amber-600 dark:text-amber-400">
                    ({hiddenSelectedCount} {lang === 'ar' ? 'مخفي بالفلتر' : lang === 'fr' ? 'masqués' : 'hidden'})
                  </span>
                )}
              </span>
              <Button
                size="sm"
                className="h-8 text-xs ms-auto"
                disabled={batchDownloading}
                onClick={() => void doDownloadSelected()}
              >
                {batchDownloading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                {t('publicAppDownloadSelected')}
              </Button>
              <Button variant="ghost" size="sm" className="h-8 text-xs" onClick={clearSelection} disabled={batchDownloading}>
                {t('publicAppClearSelection')}
              </Button>
            </div>
          )}

          {/* Loading skeleton */}
          {loading && (
            <div className="space-y-3" aria-busy="true">
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-9 w-2/3" />
            </div>
          )}

          {/* Error with inline retry */}
          {!loading && error && (
            <div className="flex flex-col items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-6 text-center">
              <AlertTriangle className="h-8 w-8 text-destructive" />
              <p className="text-sm text-destructive font-medium">{t('publicAppLoadFailed')}</p>
              <p className="text-xs text-muted-foreground" dir="ltr">{error}</p>
              <Button variant="outline" size="sm" onClick={() => fetchFiles(true)}>
                <RefreshCw className="h-4 w-4" />
                {t('publicAppRetry')}
              </Button>
            </div>
          )}

          {/* Empty state */}
          {!loading && !error && files.length === 0 && (
            <div className="flex flex-col items-center gap-2 py-12 text-center">
              <div className="h-12 w-12 rounded-full bg-muted flex items-center justify-center">
                <PackageOpen className="h-6 w-6 text-muted-foreground" />
              </div>
              <p className="text-sm font-medium text-foreground">{t('publicAppNoFiles')}</p>
              <p className="text-xs text-muted-foreground max-w-sm">{t('publicAppNoFilesHint')}</p>
            </div>
          )}

          {/* Type-filter empty state — files exist but none match the filters */}
          {!loading && !error && files.length > 0 && visibleFileCount === 0 && (
            <div className="flex flex-col items-center gap-2 py-10 text-center">
              <div className="h-10 w-10 rounded-full bg-muted flex items-center justify-center">
                <FileArchive className="h-5 w-5 text-muted-foreground" />
              </div>
              <p className="text-sm font-medium text-foreground">{t('publicAppFilterNoMatch')}</p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {searchQuery && (
                  <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => setSearchQuery('')}>
                    {t('publicAppFilterClear')}
                  </Button>
                )}
                {filter !== 'all' && (
                  <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => setFilter('all')}>
                    {t('publicAppFilterAll')}
                  </Button>
                )}
                {categoryFilter !== 'all' && (
                  <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => setCategoryFilter('all')}>
                    {t('publicAppFilterAllCategories')}
                  </Button>
                )}
                {typeFilter !== 'all' && (
                  <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => setTypeFilter('all')}>
                    {t('publicAppFilterAllTypes')}
                  </Button>
                )}
                {hideDelta && (
                  <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => updatePrefs({ hideDelta: false })}>
                    {t('publicAppShowDelta')}
                  </Button>
                )}
              </div>
            </div>
          )}

          {/* Grouped tables */}
          {!loading &&
            !error &&
            typeVisibleGroups.map((group) => {
              const Icon = platformIcon(group.platform);
              const activeKey = activeByPlatform.get(group.platform)?.storageKey;

              return (
                <div key={group.platform || 'unknown'} className="rounded-lg border overflow-hidden">
                  <div className="flex items-center justify-between gap-2 bg-muted/50 px-3 py-2 border-b">
                    <div className="flex items-center gap-2 min-w-0">
                      <Icon className="h-4 w-4 text-primary shrink-0" />
                      <span className="text-sm font-medium truncate">
                        {group.platform
                          ? platformLabel(group.platform, lang)
                          : t('publicAppUnknownPlatform')}
                      </span>
                      <Badge variant="secondary" className="text-[10px] h-4 px-1.5 rounded-full shrink-0">
                        {group.rows.length}
                      </Badge>
                    </div>
                    {activeKey && (
                      <Badge className="bg-emerald-600 hover:bg-emerald-600 text-[10px] h-4 px-1.5 rounded-full shrink-0">
                        <CheckCircle2 className="h-3 w-3 me-1" />
                        {t('publicAppStatusActive')}
                      </Badge>
                    )}
                  </div>

                  <div className="max-h-[420px] overflow-y-auto custom-scrollbar">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-8 text-xs">
                            <Checkbox
                              checked={group.rows.length > 0 && group.rows.every((r) => selected.has(r.storageKey))
                                ? true
                                : group.rows.some((r) => selected.has(r.storageKey))
                                  ? 'indeterminate'
                                  : false}
                              onCheckedChange={(v) => toggleGroup(group.rows, v === true)}
                              aria-label={t('publicAppSelectAll')}
                              className="h-3.5 w-3.5"
                            />
                          </TableHead>
                          <TableHead className="text-xs">{t('publicAppColFile')}</TableHead>
                          <TableHead className="text-xs">{t('publicAppColPushedAt')}</TableHead>
                          <TableHead className="text-xs">{t('publicAppColSize')}</TableHead>
                          <TableHead className="text-xs">{t('publicAppColVersion')}</TableHead>
                          <TableHead className="text-xs">{t('publicAppColStatus')}</TableHead>
                          <TableHead className="text-xs text-end">{t('publicAppColActions')}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {group.rows.map((file) => {
                          const active = isActiveInstaller(file);
                          const linked = !!file.version && !active;
                          const busy = activatingKey === file.storageKey;
                          const downloading = downloadingKey === file.storageKey;
                          // Delta patches + asar/outref release references are
                          // support artifacts — they can never be activated.
                          const notInstallable = file.kind === 'delta' || file.kind === 'ref';
                          // 0.6.147 — the folder path between the device group and
                          // the file (release/apk, play-store/aab, installer, patch…)
                          // — empty for pre-reorg legacy keys.
                          const subpath = storageSubpathOf(file);

                          return (
                            <TableRow key={file.storageKey} className={active ? 'bg-emerald-500/5' : undefined}>
                              <TableCell className="w-8">
                                <Checkbox
                                  checked={selected.has(file.storageKey)}
                                  onCheckedChange={(v) => toggleSelected(file.storageKey, v === true)}
                                  aria-label={`${t('publicAppSelectForDownload')} ${file.name}`}
                                  className="h-3.5 w-3.5"
                                />
                              </TableCell>
                              <TableCell className="max-w-[220px] sm:max-w-[300px]">
                                <div className="space-y-1 min-w-0">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <FileArchive className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                    <span className="text-xs font-mono truncate" dir="ltr" title={file.name}>
                                      {file.name}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                                    {subpath && (
                                      <Badge
                                        variant="outline"
                                        className="text-[9px] h-4 px-1.5 rounded-full font-mono max-w-full"
                                        dir="ltr"
                                        title={`app-versions/${file.storageKey}`}
                                      >
                                        {subpath}
                                      </Badge>
                                    )}
                                    {/* 0.6.157 — the CI Google-Play universal APK
                                        (built FROM the Play AAB) gets its own badge
                                        so the payment-test build is never confused
                                        with the direct release APK. */}
                                    {isGooglePlayArtifact(file) && (
                                      <Badge
                                        className="text-[9px] h-4 px-1.5 rounded-full bg-violet-100 text-violet-800 hover:bg-violet-100 dark:bg-violet-900/40 dark:text-violet-300"
                                        title={t('googlePlayArtifactHint')}
                                      >
                                        {t('googlePlayArtifactBadge')}
                                      </Badge>
                                    )}
                                    {/* 0.6.160 — SIGNING LABEL: status + the key
                                        that signed this binary (hover shows the
                                        full hint; the verify button lives in
                                        the actions column). */}
                                    {(() => {
                                      const sign = signingBadgeOf(file.version);
                                      if (!sign) return null;
                                      const tone = {
                                        green: 'bg-emerald-100 text-emerald-800 hover:bg-emerald-100 dark:bg-emerald-900/40 dark:text-emerald-300',
                                        amber: 'bg-amber-100 text-amber-800 hover:bg-amber-100 dark:bg-amber-900/40 dark:text-amber-300',
                                        red: 'bg-red-100 text-red-800 hover:bg-red-100 dark:bg-red-900/40 dark:text-red-300',
                                        gray: 'bg-muted text-muted-foreground hover:bg-muted',
                                      }[sign.tone];
                                      const label = {
                                        green: t('signStatusSigned'),
                                        red: t('signStatusWrongKey'),
                                        amber: t('signStatusUnsigned'),
                                        gray: t('signStatusUnverified'),
                                      }[sign.tone];
                                      const hint = sign.keyLabel
                                        ? t('signKeyOfHint').replace('{key}', sign.keyLabel)
                                        : t('signKeyNotOnFile');
                                      return (
                                        <Badge
                                          className={`text-[9px] h-4 px-1.5 rounded-full shrink-0 ${tone}`}
                                          title={hint}
                                        >
                                          <ShieldCheck className="h-2.5 w-2.5 me-1" />
                                          {label}
                                          {sign.keyLabel ? <span className="font-mono ms-1" dir="ltr">{sign.keyLabel}</span> : null}
                                        </Badge>
                                      );
                                    })()}
                                  </div>
                                </div>
                              </TableCell>
                              <TableCell className="text-xs whitespace-nowrap">
                                {formatPushedAt(file.mtimeMs, lang)}
                              </TableCell>
                              <TableCell className="text-xs whitespace-nowrap font-mono" dir="ltr">
                                {formatFileSize(file.size)}
                              </TableCell>
                              <TableCell className="text-xs font-mono" dir="ltr">
                                {file.kind === 'delta' && file.parsed?.version
                                  ? `${file.parsed.version} → ${file.versionTo ?? '—'}`
                                  : file.parsed?.version || file.version?.version || '—'}
                              </TableCell>
                              <TableCell>
                                {active ? (
                                  <Badge className="bg-emerald-600 hover:bg-emerald-600 text-[10px] h-5 px-1.5">
                                    <CheckCircle2 className="h-3 w-3 me-1" />
                                    {t('publicAppStatusActive')}
                                  </Badge>
                                ) : notInstallable ? (
                                  <Badge variant="outline" className="text-[10px] h-5 px-1.5">
                                    {file.kind === 'delta'
                                      ? t('publicAppKindDelta')
                                      : t('publicAppKindRef')}
                                  </Badge>
                                ) : linked ? (
                                  <Badge variant="secondary" className="text-[10px] h-5 px-1.5">
                                    <Link2 className="h-3 w-3 me-1" />
                                    {t('publicAppStatusLinked')}
                                  </Badge>
                                ) : (
                                  <span className="text-xs text-muted-foreground">—</span>
                                )}
                              </TableCell>
                              <TableCell className="text-end">
                                <div className="flex items-center justify-end gap-1">
                                  {/* Release-key verification applies to release APK & Play AAB only
                                      (matches backend guard — debug APKs use the debug keystore). */}
                                  {file.kind === 'installer' &&
                                    (file.platform === 'android' ||
                                      file.platform === 'android-bundle') &&
                                    file.version?.id && (
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      className="h-8 w-8 p-0"
                                      aria-label={t('signVerifyAction')}
                                      title={t('signVerifyAction')}
                                      disabled={verifyingVersionId === file.version.id}
                                      onClick={() => void verifyInstallerSignature(file)}
                                    >
                                      {verifyingVersionId === file.version.id ? (
                                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                      ) : (
                                        <ShieldCheck className="h-3.5 w-3.5" />
                                      )}
                                    </Button>
                                  )}
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    className="h-8 w-8 p-0"
                                    aria-label={t('storageCopyPath')}
                                    title={t('storageCopyPath')}
                                    onClick={() => void copyStorageKey(file.storageKey)}
                                  >
                                    <Copy className="h-3.5 w-3.5" />
                                  </Button>
                                  {/* 0.6.147 — per-file download (single-file, browser save) */}
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    className="h-8 w-8 p-0"
                                    aria-label={`${t('publicAppDownloadBtn')} ${file.name}`}
                                    title={t('publicAppDownloadBtn')}
                                    disabled={downloading}
                                    onClick={() => void doDownload(file)}
                                  >
                                    {downloading ? (
                                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                    ) : (
                                      <Download className="h-3.5 w-3.5" />
                                    )}
                                  </Button>
                                  {!active && !notInstallable && (
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      className="h-8 text-xs"
                                      disabled={busy || !!activatingKey || downloading}
                                      onClick={() => requestActivate(file)}
                                    >
                                      {busy ? (
                                        <>
                                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                          {t('publicAppActivating')}
                                        </>
                                      ) : (
                                        t('publicAppActivate')
                                      )}
                                    </Button>
                                  )}
                                </div>
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              );
            })}
        </CardContent>
      </Card>

      {/* ─── Activate overwrite confirmation ─── */}
      <AlertDialog open={!!confirmFile} onOpenChange={(open) => !open && setConfirmFile(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('publicAppActivateConfirmTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {confirmFile &&
                t('publicAppActivateConfirmBody')
                  .replace('{platform}', platformLabel(confirmFile.platform || confirmFile.parsed?.platform || '', lang))
                  .replace('{time}', formatPushedAt(confirmFile.mtimeMs, lang))}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="h-10">{t('publicAppCancel')}</AlertDialogCancel>
            <AlertDialogAction
              className="h-10"
              disabled={!!activatingKey}
              onClick={(e) => {
                e.preventDefault();
                if (confirmFile) void doActivate(confirmFile);
              }}
            >
              {activatingKey ? <Loader2 className="h-4 w-4 animate-spin" /> : t('publicAppActivate')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* ─── Upload dialog ─── */}
      <Dialog open={uploadOpen} onOpenChange={(open) => { if (!uploading) setUploadOpen(open); }}>
        <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto custom-scrollbar">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <Upload className="h-4 w-4 text-primary" />
              {t('publicAppUploadInstaller')}
            </DialogTitle>
            <DialogDescription className="text-xs">{t('publicAppUploadDesc')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {/* Drag & drop zone */}
            {!uploadFile && (
              <div
                role="button"
                tabIndex={0}
                aria-label={t('publicAppUploadDropHere')}
                className={`flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed p-8 text-center transition-colors cursor-pointer min-h-[44px] ${
                  dragOver
                    ? 'border-primary bg-primary/5'
                    : 'border-border hover:border-primary/50 hover:bg-muted/40'
                }`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={onDrop}
                onClick={() => fileInputRef.current?.click()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
              >
                <Inbox className={`h-8 w-8 ${dragOver ? 'text-primary' : 'text-muted-foreground'}`} />
                <p className="text-sm font-medium">{t('publicAppUploadDropHere')}</p>
                <p className="text-xs text-muted-foreground">{t('publicAppUploadOrPick')}</p>
              </div>
            )}
            <input
              ref={fileInputRef}
              type="file"
              className="sr-only"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) acceptFile(f);
                e.target.value = '';
              }}
            />

            {uploadFile && (
              <motion.div
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                className="space-y-4"
              >
                {/* Selected file summary — size + detection shown BEFORE upload */}
                <div className="flex items-start justify-between gap-2 rounded-lg border bg-muted/40 p-3">
                  <div className="min-w-0">
                    <p className="text-xs font-mono truncate" dir="ltr" title={uploadFile.name}>
                      {uploadFile.name}
                    </p>
                    <p className="text-xs text-muted-foreground mt-1">
                      {t('publicAppUploadSize')}:{' '}
                      <span className="font-mono" dir="ltr">{formatFileSize(uploadFile.size)}</span>
                      {' · '}
                      {t('publicAppUploadDetected')}
                    </p>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-8 text-xs shrink-0"
                    disabled={uploading}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    {t('publicAppUploadChangeFile')}
                  </Button>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <Label className="text-xs">{t('publicAppUploadPlatform')}</Label>
                    <Select
                      value={form.platform}
                      onValueChange={(v) => setForm((p) => ({ ...p, platform: v as InstallerPlatform }))}
                      disabled={uploading}
                    >
                      <SelectTrigger className="h-10 text-sm" aria-label={t('publicAppUploadPlatform')}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {INSTALLER_PLATFORMS.map((p) => (
                          <SelectItem key={p} value={p}>
                            {platformLabel(p, lang)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label className="text-xs">{t('publicAppUploadVersion')}</Label>
                    <Input
                      value={form.version}
                      onChange={(e) => setForm((p) => ({ ...p, version: e.target.value }))}
                      placeholder="0.3.5"
                      dir="ltr"
                      className="h-10 font-mono text-sm"
                      disabled={uploading}
                      aria-invalid={form.version.length > 0 && !isValidSemver(form.version)}
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label className="text-xs">{t('publicAppUploadVersionCode')}</Label>
                  <Input
                    type="number"
                    min={0}
                    value={form.versionCode}
                    onChange={(e) => setForm((p) => ({ ...p, versionCode: e.target.value }))}
                    dir="ltr"
                    className="h-10 font-mono text-sm"
                    disabled={uploading}
                  />
                </div>

                <NotesInput
                  label={t('publicAppUploadNotes')}
                  value={form.notes}
                  onChange={(notes) => setForm((p) => ({ ...p, notes }))}
                  disabled={uploading}
                />

                <div className="flex items-center justify-between rounded-lg border p-3">
                  <div className="space-y-0.5">
                    <Label className="text-xs font-medium">{t('publicAppUploadMandatory')}</Label>
                    <p className="text-[11px] text-muted-foreground">{t('publicAppUploadMandatoryHint')}</p>
                  </div>
                  <Switch
                    checked={form.isMandatory}
                    onCheckedChange={(checked) => setForm((p) => ({ ...p, isMandatory: checked }))}
                    disabled={uploading}
                    aria-label={t('publicAppUploadMandatory')}
                  />
                </div>

                {uploading && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs text-muted-foreground">
                      <span className="flex items-center gap-1.5">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        {t('publicAppUploading')}
                      </span>
                      <span className="font-mono" dir="ltr">{uploadProgress}%</span>
                    </div>
                    <Progress value={uploadProgress} className="h-2" />
                  </div>
                )}
              </motion.div>
            )}
          </div>

          <DialogFooter>
            <Button variant="outline" className="h-10" onClick={() => setUploadOpen(false)} disabled={uploading}>
              {t('publicAppCancel')}
            </Button>
            <Button className="h-10" onClick={() => void submitUpload()} disabled={!canUpload}>
              {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
              {t('publicAppUploadStart')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

    </div>
  );
}
