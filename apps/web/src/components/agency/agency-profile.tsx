'use client';

import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useAppStore } from '@/store/use-app-store';
// 0.6.16 — revalidate view data when the app resumes to the foreground
import { useResumeRefresh } from '@/lib/resume-refresh';
import { AccountUidChip } from '@/components/shared/account-log-tools';
import { useLanguage } from '@/hooks/use-language';
import { useUpload } from '@/hooks/use-upload';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import { Badge } from '@/components/ui/badge';
import {
  Building2,
  MapPin,
  Phone,
  Mail,
  QrCode,
  Camera,
  Save,
  Loader2,
  Pencil,
  Check,
  X,
  Copy,
  Download,
  Clock,
  Share2,
  MessageCircle,
  Send,
  BadgeCheck,
  Radio,
  Zap,
  Volume2,
  CalendarDays,
  Monitor,
} from 'lucide-react';
import { motion } from 'framer-motion';
import { toast } from 'sonner';
import QRCode from 'qrcode';
import type { TranslationKeys } from '@/i18n';
import { getProxiedUrl } from '@/lib/utils';
import { apiFetch } from '@/lib/api-fetch';
import { logError } from '@/lib/remote-logger';
import { unwrapListPayload } from '@/lib/list-payload';
import { formatWorkingDaysList } from '@/lib/enum-i18n';
import { AgencyCategorySelect } from '@/components/agency/agency-category-select';
import { BUILT_IN_CATEGORY_OPTIONS } from '@/hooks/use-agency-categories';
// Task 5-b — specialty picker for the profile editor (categories dictionary
// with specialties, module-cached; silent-degrade on fetch failure).
import {
  fetchCategoriesWithSpecialties,
  findCategoryBySlug,
  localizeSpecialtyName,
  type AgencySpecialty,
} from '@/hooks/use-category-terms';
// Task 2-d — preview the picked logo before it is uploaded/set active.
import { ImageUploadPreviewDialog } from '@/components/shared/image-upload-preview-dialog';
// Task 5 — Algeria address selectors (58 wilayas + their communes).
import {
  WilayaSelect,
  CommuneSelect,
  composeLocationLabel,
} from '@/components/shared/algeria-location-selects';
import { findWilayaByCode, findWilayaCentroid } from '@/lib/algeria-locations';
// r21-5 — map-follows-inputs: the wilaya→centroid jump is debounced.
import { useDebounce } from '@/hooks/use-debounce';
// Task 51-b — agency location map (provider abstraction, spec §31/§35).
import { MapLocationPicker, type GeocodeComponents } from '@/components/shared/map/map-location-picker';
import { AgencyLocationMap } from '@/components/shared/map/agency-location-map';
// r26 — explicit GPS auto-fill for the profile address (user request).
import { GpsAddressButton, type GpsFillOutcome } from '@/components/shared/map/gps-address-button';
import {
  findWilayaCodeByGeocodeName,
  matchCommuneInWilaya,
} from '@/lib/map/gps-field-matching';

// ─── Task 2-c — tolerant wilaya helpers (client-side copies, same logic as
// create-agency-form.tsx; server code is NOT imported on purpose) ──────────

/** Official two-digit ANI wilaya codes 01-58 (corrected class — the old
 * [1-5][0-8] silently rejected the real codes 19/29/39/49). */
const WILAYA_CODE_REGEX = /^(0[1-9]|[1-4][0-9]|5[0-8])$/;

/** Arabic-Indic/Eastern Arabic-Indic digits → ASCII, non-digits stripped,
 * 1-2 digit values padded to the canonical two-digit form; anything else
 * (e.g. a full 5-digit postal code) is returned unchanged. */
const normalizeWilayaInput = (v: string): string => {
  const mapped = v
    .replace(/[\u0660-\u0669]/g, (ch) => String(ch.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (ch) => String(ch.charCodeAt(0) - 0x06F0));
  const digits = mapped.replace(/\D/g, '');
  if (digits.length >= 1 && digits.length <= 2) return digits.padStart(2, '0');
  return mapped.trim();
};

interface AgencyInfo {
  id: string;
  name: string;
  nameAr?: string;
  nameFr?: string;
  address: string;
  addressAr?: string;
  category: string;
  phone: string;
  email?: string;
  code: string;
  logoUrl?: string;
  workingHoursStart?: string;
  workingHoursEnd?: string;
  workingDays?: string;
  // Task 37: real queue state from GET /api/agency/profile. Optional so the
  // component still renders against older payloads (desktop local API).
  isQueueOpen?: boolean;
  queuePaused?: boolean;
  // Task 5: Algeria address (wilaya = two-digit official code, city =
  // commune/baladiya Latin name). Optional — older payloads omit them.
  wilaya?: string;
  city?: string;
  // Task 51-b: canonical agency location (spec §2). Optional — payloads
  // from older cloud/desktop builds omit them entirely.
  latitude?: number | null;
  longitude?: number | null;
  postalCode?: string | null;
  locationVerified?: string | null;
  locationSource?: string | null;
  // Task 5-b — Agencies Management specialties. GET /api/agency/profile now
  // returns the parsed ids + resolved localized names; the editor toggles
  // ids on the draft and the spread-save PATCH carries specialtyIds
  // (empty array clears; the `specialties` objects are stripped on save).
  specialtyIds?: string[] | null;
  specialties?: AgencySpecialty[] | null;
}

// ─── Task 83-b — branch row for the profile switcher (subset of the fields
// GET /api/agency/branches returns; optional so older payloads render) ─────
interface BranchProfileRow {
  id: string;
  name: string;
  nameAr?: string | null;
  nameFr?: string | null;
  specialName?: string | null;
  subCode?: string | null;
  address?: string | null;
  phone?: string | null;
  isActive: boolean;
  isMain: boolean;
  latitude?: number | null;
  longitude?: number | null;
  city?: string | null;
  wilaya?: string | null;
  postalCode?: string | null;
  _count?: { counters?: number; staff?: number };
}

/** Round 15 — localized weekday list for the workingDays CSV (0=Sunday).
 *  Task 31-A: delegated to the shared formatWorkingDaysList and driven by the
 *  app language (was navigator.language, which ignored the in-app ar/fr
 *  selection on English-locale machines). Falls back to the raw CSV when the
 *  list cannot be formatted. */
function formatWorkingDays(csv: string, lang: 'en' | 'ar' | 'fr'): string {
  return formatWorkingDaysList(csv, lang, { short: true }) || csv;
}

export function AgencyProfile() {
  const user = useAppStore((s) => s.user);
  const { t, lang } = useLanguage();
  // 0.6.16 — resume revalidation nonce (see lib/resume-refresh.ts).
  const [resumeNonce, setResumeNonce] = useState(0);
  useResumeRefresh(() => setResumeNonce((n) => n + 1));
  const [profile, setProfile] = useState<AgencyInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [editMode, setEditMode] = useState(false);
  const [saving, setSaving] = useState(false);
  // 0.6.54 — owner/staff phone numbers for the agency-phone picker: the
  // agency phone must be a DEDICATED number or one of THESE numbers (the
  // server rejects anything held by an unrelated account).
  const [phoneOptions, setPhoneOptions] = useState<{
    owner: { name: string; phone: string } | null;
    staff: { name: string; phone: string }[];
    current: string | null;
  } | null>(null);
  // Client-side generated QR (PNG data URL) — works OFFLINE on the desktop
  // (the old flow fetched an SVG from /api/agency/qr-code, which the local
  // API answered with a JSON placeholder → the QR section never rendered).
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [qrLoading, setQrLoading] = useState(false);
  const logoInputRef = useRef<HTMLInputElement>(null);
  // Task 2-d — logo preview dialog: pick → preview → confirm uploads + swaps.
  const [logoPreviewOpen, setLogoPreviewOpen] = useState(false);
  const [pendingLogoFile, setPendingLogoFile] = useState<File | null>(null);
  const [pendingLogoUrl, setPendingLogoUrl] = useState<string | null>(null);
  const [logoUploading, setLogoUploading] = useState(false);
  // Task 51-b — set when the owner re-picks the pin this session; drives the
  // locationSource/locationVerified overrides in the save payload (spec §35).
  const [locationChanged, setLocationChanged] = useState(false);
  const [locationSourceOverride, setLocationSourceOverride] = useState<'GOOGLE' | 'OPENFREEMAP' | 'DEVICE_GPS' | null>(null);
  // r21-5 — map-follows-inputs (edit mode only): a USER-driven wilaya change
  // (wilaya select or the zip-prefix cascade) re-centers the picker on the
  // wilaya seat centroid after a short debounce. Ordering stamps: a pin
  // placed after the wilaya edit wins; server-loaded values never trigger
  // the jump (lastWilayaEditAtRef is only stamped by user handlers).
  const lastWilayaEditAtRef = useRef<number | null>(null);
  const lastPinAtRef = useRef<number | null>(null);
  const prevCentroidWilayaRef = useRef<string>('');

  // ─── Task 83-b — branch profile switcher ──────────────────────────────────
  // activeBranchId === null → agency-wide view (EXACTLY the pre-83 render);
  // a branch id additionally shows the Branch profile card below. The chips
  // row renders only when the agency actually HAS branches.
  const [branches, setBranches] = useState<BranchProfileRow[]>([]);
  const [activeBranchId, setActiveBranchId] = useState<string | null>(null);
  const [branchQrDataUrl, setBranchQrDataUrl] = useState<string | null>(null);
  const [activeBranchCounters, setActiveBranchCounters] = useState<number | null>(null);

  // Task 5-b — categories dictionary (with specialties) for the editor chips.
  const [categoryRows, setCategoryRows] = useState<Awaited<ReturnType<typeof fetchCategoriesWithSpecialties>>>([]);
  useEffect(() => {
    let cancelled = false;
    fetchCategoriesWithSpecialties()
      .then((rows) => { if (!cancelled) setCategoryRows(rows); })
      .catch(() => { /* silent — the picker degrades to the hint text */ });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    fetchProfile();
    fetchBranches();
    // resumeNonce — 0.6.16: refetch when the app resumes to the foreground.
  }, [resumeNonce]);

  const fetchProfile = async () => {
    setLoading(true);
    try {
    const params = user?.agencyId ? `?agencyId=${user.agencyId}` : '';
    const res = await apiFetch(`/api/agency/profile${params}`);
    if (res.ok) {
        const data = await res.json();
        setProfile(data);
        // r21-5 — server truth resets the map-follow stamps AND re-baselines
        // the centroid watcher: loaded values are never "user edits", so a
        // mount/save/resume refetch can never yank the pin to a centroid.
        lastWilayaEditAtRef.current = null;
        lastPinAtRef.current = null;
        prevCentroidWilayaRef.current = (data?.wilaya ?? '').trim();
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setLoading(false);
    }
  };

  // 0.6.54 — owner/staff phone numbers for the agency-phone picker
  // (GET /api/agency/phone-options). Best-effort: an older cloud without the
  // endpoint simply leaves the picker empty and the free-typed input works.
  useEffect(() => {
    let alive = true;
    apiFetch('/api/agency/phone-options')
      .then(async (res) => {
        if (!alive || !res.ok) return null;
        return res.json().catch(() => null);
      })
      .then((data) => {
        if (alive && data?.success) {
          setPhoneOptions({
            owner: data.owner ?? null,
            staff: Array.isArray(data.staff) ? data.staff : [],
            current: data.current ?? null,
          });
        }
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, []);

  // Task 83-b — the switcher's branch list. GET /api/agency/branches returns
  // the SESSION agency's branches; the ?agencyId param mirrors the profile
  // fetch above. Same unwrap as agency-branches (Task 45: the local dual
  // envelope arrives auto-unwrapped as a raw array).
  const fetchBranches = async () => {
    try {
      const params = user?.agencyId ? `?agencyId=${user.agencyId}` : '';
      const res = await apiFetch(`/api/agency/branches${params}`);
      if (res.ok) {
        const data = await res.json();
        setBranches(unwrapListPayload<BranchProfileRow>(data, ['branches']));
      }
    } catch {
      // silent — the switcher simply does not render
    }
  };

  const activeBranch = useMemo(
    () => branches.find((b) => b.id === activeBranchId) ?? null,
    [branches, activeBranchId],
  );

  const getBranchDisplayName = (b: BranchProfileRow) => {
    if (lang === 'ar' && b.nameAr) return b.nameAr;
    if (lang === 'fr' && b.nameFr) return b.nameFr;
    return b.name;
  };

  // Task 83-b — per-branch QR, generated client-side with the same bundled
  // `qrcode` package as the agency QR (offline-safe on the desktop shell).
  // Encodes <origin>/?branch=<subCode> — the branch deep-link (Task 83-c
  // opens that branch's profile on the customer side).
  useEffect(() => {
    if (!activeBranch?.subCode) {
      setBranchQrDataUrl(null);
      return;
    }
    let cancelled = false;
    const base = typeof window !== 'undefined' ? window.location.origin : '';
    QRCode.toDataURL(`${base}/?branch=${encodeURIComponent(activeBranch.subCode)}`, {
      margin: 2,
      width: 256,
      color: { dark: '#047857', light: '#ffffff' },
    })
      .then((url) => { if (!cancelled) setBranchQrDataUrl(url); })
      .catch(() => { if (!cancelled) setBranchQrDataUrl(null); });
    return () => { cancelled = true; };
  }, [activeBranch?.subCode]);

  // Task 83-b — ACTIVE counters count for the selected branch (the list
  // _count is the TOTAL counters; the branch card needs the active ones).
  // Falls back to the total when the counters endpoint is unavailable.
  useEffect(() => {
    if (!activeBranch) {
      setActiveBranchCounters(null);
      return;
    }
    let cancelled = false;
    apiFetch(`/api/agency/branches/${activeBranch.id}/counters`)
      .then(async (res) => {
        if (!res.ok) throw new Error('counters unavailable');
        const data = await res.json();
        const rows = unwrapListPayload<{ isActive: boolean }>(data, ['counters']);
        if (!cancelled) setActiveBranchCounters(rows.filter((c) => c.isActive).length);
      })
      .catch(() => {
        if (!cancelled) setActiveBranchCounters(activeBranch._count?.counters ?? null);
      });
    return () => { cancelled = true; };
  }, [activeBranch]);

  // Task 83-b — copy the branch sub code (same clipboard + fallback pattern
  // as handleCopyLink below).
  const handleCopySubCode = async (subCode: string) => {
    try {
      await navigator.clipboard.writeText(subCode);
      toast.success(t('branchSubCodeCopied'));
    } catch {
      const textArea = document.createElement('textarea');
      textArea.value = subCode;
      document.body.appendChild(textArea);
      textArea.select();
      document.execCommand('copy');
      document.body.removeChild(textArea);
      toast.success(t('branchSubCodeCopied'));
    }
  };

  const fetchQrCode = useCallback(async (code: string) => {
    if (!code) return;
    setQrLoading(true);
    try {
      // Same payload the cloud endpoint encodes (<app-url>/?code=<code>),
      // generated locally with the bundled `qrcode` package — no server
      // round-trip, works offline on the desktop shell.
      const base = typeof window !== 'undefined' ? window.location.origin : '';
      const dataUrl = await QRCode.toDataURL(`${base}/?code=${encodeURIComponent(code)}`, {
        margin: 1,
        width: 240,
        color: { dark: '#065f46', light: '#ffffff' },
      });
      setQrDataUrl(dataUrl);
    } catch {
      // silent — placeholder icon renders instead
    } finally {
      setQrLoading(false);
    }
  }, []);

  useEffect(() => {
    if (profile?.code) {
      fetchQrCode(profile.code);
    }
  }, [profile?.code, fetchQrCode]);

  const handleSave = async () => {
    setSaving(true);
    try {
      // Task 5 — wilaya/city are sent as a coherent PAIR only: the stored
      // city counts as selected when it belongs to the selected wilaya's
      // commune list (case-insensitive). Empty strings are never sent (they
      // would fail the API's min(1) validation); absent keys leave the
      // currently stored values untouched, so the UI cannot crash against a
      // cloud that does not accept the fields yet either.
      // Task 5-b — `specialties` (resolved NAME objects from the GET) is
      // stripped from the save payload; `specialtyIds` stays in restProfile
      // so the PATCH carries the draft selection (empty array clears).
      const { wilaya: _saveWilaya, city: _saveCity, specialties: _saveSpecialties, ...restProfile } = profile ?? {};
      const payload: Record<string, unknown> = { ...restProfile, agencyId: user?.agencyId };
      const pairWilaya = profile?.wilaya ?? '';
      const pairCity = selectedCommune;
      if (pairWilaya && pairCity) {
        payload.wilaya = pairWilaya;
        payload.city = pairCity;
      }
      // Task 51-b — canonical location (spec §2/§28): coordinates live in
      // TEMPORARY state until Save; when the owner re-picked the pin this
      // session the source/verified pair is refreshed too (spec §35).
      if (locationChanged) {
        payload.latitude = profile?.latitude ?? null;
        payload.longitude = profile?.longitude ?? null;
        payload.locationSource = locationSourceOverride ?? profile?.locationSource ?? 'MANUAL';
        payload.locationVerified =
          locationSourceOverride === 'DEVICE_GPS' ? 'VERIFIED' : 'UNVERIFIED';
      }
      const res = await apiFetch('/api/agency/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        toast.success(t('success'));
        setEditMode(false);
        // Task 5 — re-sync local state with the server truth: location pairs
        // that were omitted from the payload (no coherent wilaya+commune)
        // keep their stored values, so the read view must reflect the
        // server, not the half-edited local draft.
        fetchProfile();
      } else {
        const data = await res.json();
        toast.error(data.error || t('error'));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setSaving(false);
    }
  };

  const updateField = (field: keyof AgencyInfo, value: string) => {
    setProfile((prev) => (prev ? { ...prev, [field]: value } : prev));
  };

  // Task 5-b — category change: keep only the selected ids that belong to the
  // NEW category (specialties are per-category rows → the old selection is
  // dropped; usually to an empty "all specialties" state).
  const handleProfileCategoryChange = (category: string) => {
    setProfile((prev) => {
      if (!prev) return prev;
      const validIds = new Set(
        findCategoryBySlug(categoryRows, category)?.specialties.map((s) => s.id) ?? [],
      );
      return { ...prev, category, specialtyIds: (prev.specialtyIds ?? []).filter((id) => validIds.has(id)) };
    });
  };

  // Task 5-b — toggle one specialty id on the draft selection (chips are a
  // multi-select; empty = all specialties of the category apply).
  const toggleProfileSpecialty = (specialtyId: string) => {
    setProfile((prev) => {
      if (!prev) return prev;
      const current = prev.specialtyIds ?? [];
      const next = current.includes(specialtyId)
        ? current.filter((id) => id !== specialtyId)
        : [...current, specialtyId];
      return { ...prev, specialtyIds: next };
    });
  };

  // Task 5-b — chip options: ALL active specialties of the CURRENT profile
  // category (UI-language names via localizeSpecialtyName).
  const profileSpecialtyOptions = useMemo(
    () => findCategoryBySlug(categoryRows, profile?.category)?.specialties ?? [],
    [categoryRows, profile?.category],
  );

  // Task 2-d — file pick only VALIDATES + OPENS the preview dialog now;
  // the upload runs in handleLogoPreviewConfirm on user confirm.
  const handleLogoPick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // Allow re-picking the same file later
    e.target.value = '';
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      toast.error(t('fileTooLarge'));
      return;
    }
    setPendingLogoFile(file);
    setPendingLogoUrl(URL.createObjectURL(file));
    setLogoPreviewOpen(true);
  };

  // Task 2-d — close + cleanup (also used by the dialog's own onOpenChange).
  const closeLogoPreview = () => {
    setLogoPreviewOpen(false);
    setPendingLogoFile(null);
    if (pendingLogoUrl) URL.revokeObjectURL(pendingLogoUrl);
    setPendingLogoUrl(null);
  };

  // Task 2-d — confirm runs the ORIGINAL upload flow (temporary profile state;
  // persistence still happens through the Save button) and then best-effort
  // deletes the replaced logo upload (fire-and-forget, never blocks the UX).
  const handleLogoPreviewConfirm = async () => {
    if (!pendingLogoFile) return;
    setLogoUploading(true);
    try {
      // Capture the CURRENT logo BEFORE overwriting so the replaced upload
      // can be removed from the server.
      const previousLogoUrl = profile?.logoUrl || null;
      const form = new FormData();
      form.append('file', pendingLogoFile);
      // Task 24 FIX: declare the upload type as a form field too —
      // the cloud route reads formData 'type' first and previously
      // only saw 'general'.
      form.append('type', 'logo');
      const uploadRes = await apiFetch('/api/upload?type=logo', { method: 'POST', body: form });
      if (uploadRes.ok) {
        const uploadData = await uploadRes.json();
        updateField('logoUrl', uploadData.url);
        toast.success(t('success'));
        closeLogoPreview();
        if (
          previousLogoUrl &&
          previousLogoUrl !== uploadData.url &&
          previousLogoUrl.includes('/api/upload/file/')
        ) {
          apiFetch('/api/upload/asset', {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: previousLogoUrl }),
          }).catch(() => { /* best-effort cleanup */ });
        }
      } else {
        // 0.6.55 — image failures carry the profile-image trigger tag.
        const detail = await uploadRes.json().catch(() => ({}));
        logError('profile', `agency logo upload failed (HTTP ${uploadRes.status})`, { status: uploadRes.status, error: (detail as { error?: string })?.error }, 'profile-image');
        toast.error(t('error'));
      }
    } catch (err) {
      logError('profile', 'agency logo upload threw', { error: err instanceof Error ? err.message : String(err) }, 'profile-image');
      toast.error(t('error'));
    } finally {
      setLogoUploading(false);
    }
  };

  // Task 51-b — picker → TEMPORARY profile state (spec §28); persistence
  // happens through the existing Save button (handleSave payload override).
  const handleLocationChange = (lat: number | null, lng: number | null) => {
    lastPinAtRef.current = Date.now(); // r21-5 — explicit pick outranks the centroid follow
    setProfile((prev) => (prev ? { ...prev, latitude: lat, longitude: lng } : prev));
    setLocationChanged(true);
  };
  // r21-5 — debounced wilaya→centroid follow (EDIT MODE ONLY): moves the
  // picker pin to the wilaya seat when the user changes the wilaya via the
  // select or the postal-code cascade. Server-loaded values never stamp
  // lastWilayaEditAtRef → loading/saving a profile never moves the pin.
  const debouncedProfileWilaya = useDebounce(profile?.wilaya ?? '', 400);
  useEffect(() => {
    if (!editMode) return;
    const code = (debouncedProfileWilaya || '').trim();
    const prev = prevCentroidWilayaRef.current;
    prevCentroidWilayaRef.current = code;
    if (code === prev) return; // not a wilaya change
    if (lastWilayaEditAtRef.current == null) return; // server-loaded value
    if (lastPinAtRef.current != null && lastPinAtRef.current > lastWilayaEditAtRef.current) {
      return; // the user fine-tuned the pin after this edit — never fight them
    }
    if (!WILAYA_CODE_REGEX.test(code)) return;
    const centroid = findWilayaCentroid(code);
    if (!centroid) return;
    // locationSource drops to 'MANUAL': the coordinates no longer come from
    // the map/device, so a later Save must not keep a stale VERIFIED stamp.
    setProfile((prevP) =>
      prevP ? { ...prevP, latitude: centroid.lat, longitude: centroid.lng, locationSource: 'MANUAL' } : prevP,
    );
    setLocationChanged(true);
  }, [debouncedProfileWilaya, editMode]);

  const handleLocationSource = (source: 'GOOGLE' | 'OPENFREEMAP' | 'DEVICE_GPS') => {
    setLocationSourceOverride(source);
  };

  // r26 — GPS auto-fill for the profile address fields (user request): the
  // picker previously had no addressFields plumbing here, so neither its
  // "use my location" button nor the new explicit GPS button could fill
  // the address. An explicit fill overwrites the matched fields and stamps
  // DEVICE_GPS (→ VERIFIED on save, same rule as the create wizard);
  // COARSE fixes only move the pin (r21-5 honest-GPS policy).
  const applyGpsComponents = (c: {
    formatted: string | null;
    street: string | null;
    wilaya: string | null;
    city: string | null;
    postalCode: string | null;
  }) => {
    setProfile((prev) => {
      if (!prev) return prev;
      const next = { ...prev };
      const text = c.formatted || c.street;
      if (text) next.address = text;
      const code = findWilayaCodeByGeocodeName(c.wilaya);
      if (code && code !== prev.wilaya) {
        next.wilaya = code;
        next.city = ''; // dependent list — reset the commune
      } else if (code) {
        next.wilaya = code;
      }
      const commune = matchCommuneInWilaya(next.wilaya || '', c.city);
      if (commune) next.city = commune;
      if (c.postalCode) next.postalCode = c.postalCode;
      return next;
    });
  };

  const handleGpsDetectedAddress = (components: GeocodeComponents) => {
    if (components.coarse) return; // passive path — never fill from a coarse fix
    applyGpsComponents(components);
  };

  const handleProfileGpsOutcome = (outcome: GpsFillOutcome) => {
    if (!editMode) return;
    if (outcome.kind === 'OK') {
      applyGpsComponents(outcome.components);
      handleLocationChange(outcome.coords.lat, outcome.coords.lng);
      handleLocationSource('DEVICE_GPS');
    } else if (outcome.kind === 'COARSE') {
      handleLocationChange(outcome.coords.lat, outcome.coords.lng);
      handleLocationSource('DEVICE_GPS');
    }
  };

  // Task 5 — effective commune selection: the stored city only counts as
  // selected when it belongs to the currently-selected wilaya (case-
  // insensitive match against that wilaya's commune list). A city that does
  // not match (legacy default "M'Sila" under a different wilaya, an older
  // payload, …) leaves the commune selector unselected instead of showing a
  // bogus value. Recomputed on profile changes so a wilaya switch resets it.
  const selectedCommune = useMemo(() => {
    const city = profile?.city ?? '';
    const wilayaCodeValue = profile?.wilaya ?? '';
    if (!city || !wilayaCodeValue) return '';
    const wilaya = findWilayaByCode(wilayaCodeValue);
    if (!wilaya) return '';
    return wilaya.communes.some((c) => c.name.toLowerCase() === city.toLowerCase()) ? city : '';
  }, [profile?.city, profile?.wilaya]);

  const getCategoryLabel = (cat: string) => {
    // Built-ins resolve through the shared 25-option list; custom categories
    // (user-entered names) display as-is.
    const found = BUILT_IN_CATEGORY_OPTIONS.find((c) => c.value === cat.toUpperCase());
    return found ? t(found.labelKey as TranslationKeys) : cat;
  };

  const agencyLink = profile?.code ? `${typeof window !== 'undefined' ? window.location.origin : ''}/?code=${profile.code}` : '';

  const handleCopyLink = async () => {
    if (!agencyLink) return;
    try {
      await navigator.clipboard.writeText(agencyLink);
      toast.success(t('linkCopied'));
    } catch {
      // Fallback
      const textArea = document.createElement('textarea');
      textArea.value = agencyLink;
      document.body.appendChild(textArea);
      textArea.select();
      document.execCommand('copy');
      document.body.removeChild(textArea);
      toast.success(t('linkCopied'));
    }
  };

  const handleDownloadQr = () => {
    if (!qrDataUrl) return;
    const a = document.createElement('a');
    a.href = qrDataUrl;
    a.download = `blasti-${profile?.code || 'qr'}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    toast.success(t('downloaded'));
  };

  const getAgencyNameForShare = () => {
    if (lang === 'ar' && profile?.nameAr) return profile.nameAr;
    if (lang === 'fr' && profile?.nameFr) return profile.nameFr;
    return profile?.name || t('appName');
  };

  const shareText = `Join the queue at ${getAgencyNameForShare()}`;
  const currentUrl = typeof window !== 'undefined' ? window.location.origin : '';
  const agencyShareUrl = profile?.code ? `${currentUrl}/?code=${profile.code}` : currentUrl;

  const handleShareWhatsApp = () => {
    window.open(`https://wa.me/?text=${encodeURIComponent(shareText)}%20${encodeURIComponent(agencyShareUrl)}`, '_blank');
  };

  const handleShareTelegram = () => {
    window.open(`https://t.me/share/url?url=${encodeURIComponent(agencyShareUrl)}&text=${encodeURIComponent(shareText)}`, '_blank');
  };

  const handleShareFacebook = () => {
    window.open(`https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(agencyShareUrl)}&quote=${encodeURIComponent(shareText)}`, '_blank');
  };

  if (loading) {
    return (
      <div className="p-4 lg:p-6 space-y-4">
        <Skeleton className="h-8 w-40" />
        <div className="rounded-2xl overflow-hidden shimmer-loading">
          <Skeleton className="h-32 skeleton-shimmer-enhanced" />
          <Skeleton className="h-48 skeleton-shimmer-enhanced" />
        </div>
        <Skeleton className="h-40 rounded-2xl skeleton-shimmer-enhanced" />
      </div>
    );
  }

  // Check if agency is currently open
  const isCurrentlyOpen = (() => {
    if (!profile?.workingHoursStart || !profile?.workingHoursEnd) return null;
    const now = new Date();
    const [sh, sm] = profile.workingHoursStart.split(':').map(Number);
    const [eh, em] = profile.workingHoursEnd.split(':').map(Number);
    const cur = now.getHours() * 60 + now.getMinutes();
    const startMin = sh * 60 + sm;
    const endMin = eh * 60 + em;
    if (startMin > endMin) return cur >= startMin || cur < endMin;
    return cur >= startMin && cur < endMin;
  })();

  return (
    <div className="p-4 lg:p-6 space-y-5">
      {/* Account UID — immutable, one-tap copy (logs-1/uid-0.6.14) */}
      {user?.uid ? (
        <div className="flex items-center gap-3 flex-wrap">
          <AccountUidChip uid={user.uid} />
        </div>
      ) : null}
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-foreground">{t('agencyProfile')}</h1>
        {editMode ? (
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              className="rounded-lg h-9"
              onClick={() => {
                setEditMode(false);
                fetchProfile();
              }}
            >
              <X className="h-4 w-4 me-1.5" />
              {t('cancel')}
            </Button>
            <Button
              size="sm"
              className="bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg h-9"
              onClick={handleSave}
              disabled={saving}
            >
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
              {t('save')}
            </Button>
          </div>
        ) : (
          <Button
            variant="outline"
            size="sm"
            className="rounded-lg h-9"
            onClick={() => setEditMode(true)}
          >
            <Pencil className="h-4 w-4 me-1.5" />
            {t('edit')}
          </Button>
        )}
      </div>

      {/* Task 83-b — Branch switcher: agency-wide (default, current behavior)
          + one chip per branch. Horizontal scroll on mobile. Renders ONLY
          when the agency has branches; absent → the page renders exactly as
          before. */}
      {branches.length > 0 && (
        <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}>
          <div className="flex items-center gap-2 mb-2">
            <Building2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
            <p className="text-sm font-semibold text-foreground">{t('branchSwitcher')}</p>
          </div>
          <div className="flex gap-2 overflow-x-auto pb-1">
            <motion.button
              whileTap={{ scale: 0.98 }}
              onClick={() => setActiveBranchId(null)}
              className={`flex-shrink-0 px-3.5 py-2 rounded-full text-xs font-medium border transition-colors ${
                activeBranchId === null
                  ? 'bg-emerald-600 border-emerald-600 text-white shadow-sm shadow-emerald-500/20'
                  : 'bg-white dark:bg-gray-900/80 border-gray-200 dark:border-gray-700 text-muted-foreground hover:border-emerald-300 dark:hover:border-emerald-700'
              }`}
            >
              {t('agencyWide')}
            </motion.button>
            {branches.map((b) => (
              <motion.button
                key={b.id}
                whileTap={{ scale: 0.98 }}
                onClick={() => setActiveBranchId(b.id)}
                className={`flex-shrink-0 px-3.5 py-2 rounded-full text-xs font-medium border transition-colors flex items-center gap-1.5 ${
                  activeBranchId === b.id
                    ? 'bg-emerald-600 border-emerald-600 text-white shadow-sm shadow-emerald-500/20'
                    : 'bg-white dark:bg-gray-900/80 border-gray-200 dark:border-gray-700 text-muted-foreground hover:border-emerald-300 dark:hover:border-emerald-700'
                }`}
              >
                <span className="max-w-40 truncate">{b.specialName?.trim() || getBranchDisplayName(b)}</span>
                {b.isMain ? (
                  <span
                    className={`text-[9px] px-1 py-0.5 rounded flex-shrink-0 ${
                      activeBranchId === b.id
                        ? 'bg-white/20 text-white'
                        : 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400'
                    }`}
                  >
                    {t('mainBranch')}
                  </span>
                ) : b.subCode ? (
                  <span
                    className={`font-mono text-[10px] px-1 py-0.5 rounded flex-shrink-0 ${
                      activeBranchId === b.id
                        ? 'bg-white/20 text-white'
                        : 'bg-teal-50 dark:bg-teal-900/30 text-teal-700 dark:text-teal-400'
                    }`}
                    dir="ltr"
                  >
                    {b.subCode}
                  </span>
                ) : null}
              </motion.button>
            ))}
          </div>
        </motion.div>
      )}

      {/* Task 83-b — Branch profile card (only when a branch chip is active).
          When NO branch chip is selected the page renders exactly as today. */}
      {activeBranch && (
        <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}>
          <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 dark:border-gray-800/50 dark:backdrop-blur-sm dark:shadow-gray-900/50">
            <CardHeader className="pb-3">
              <div className="flex items-center justify-between gap-2">
                <CardTitle className="text-base flex items-center gap-2">
                  <Building2 className="h-4 w-4 text-emerald-600" />
                  {t('branchProfile')}
                </CardTitle>
                {activeBranch.isMain && (
                  <Badge className="bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400 border-0 text-[10px] px-1.5 py-0.5">
                    {t('mainBranch')}
                  </Badge>
                )}
              </div>
            </CardHeader>
            <CardContent className="space-y-4">
              {/* Display name (specialName || name) + subCode + copy */}
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-foreground truncate">
                    {activeBranch.specialName?.trim() || getBranchDisplayName(activeBranch)}
                  </p>
                  {activeBranch.subCode && (
                    <p className="text-xs font-mono text-emerald-700 dark:text-emerald-400 mt-0.5" dir="ltr">
                      {activeBranch.subCode}
                    </p>
                  )}
                </div>
                {activeBranch.subCode && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-9 rounded-lg text-xs gap-1.5"
                    onClick={() => handleCopySubCode(activeBranch.subCode!)}
                  >
                    <Copy className="h-3.5 w-3.5" />
                    {t('copy')}
                  </Button>
                )}
              </div>

              {/* Branch QR — client-side, encodes ?branch=<subCode> */}
              {activeBranch.subCode && (
                <div className="flex items-center gap-4 p-3 rounded-xl bg-muted/50 dark:bg-gray-800/50">
                  <div className="h-28 w-28 rounded-xl bg-white dark:bg-gray-900 flex items-center justify-center border-2 border-gray-200 dark:border-gray-700 shadow-sm overflow-hidden flex-shrink-0">
                    {branchQrDataUrl ? (
                      <img
                        src={branchQrDataUrl}
                        alt={`QR code — branch ${activeBranch.subCode}`}
                        className="h-full w-full object-contain p-1.5"
                      />
                    ) : (
                      <QrCode className="h-8 w-8 text-muted-foreground" />
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground min-w-0">{t('branchQrDesc')}</p>
                </div>
              )}

              {/* Location: branch coordinates when present (same shared map
                  the agency profile uses), else address text + note. */}
              {activeBranch.latitude != null && activeBranch.longitude != null ? (
                <AgencyLocationMap
                  agency={{
                    latitude: activeBranch.latitude,
                    longitude: activeBranch.longitude,
                    name: activeBranch.specialName?.trim() || getBranchDisplayName(activeBranch),
                    address: activeBranch.address ?? null,
                    city: composeLocationLabel(activeBranch.wilaya ?? '', activeBranch.city ?? '', lang) || null,
                  }}
                  height={220}
                />
              ) : (
                <div className="rounded-xl border border-amber-200 dark:border-amber-800/60 bg-amber-50 dark:bg-amber-900/20 p-3 text-xs text-amber-800 dark:text-amber-200">
                  {activeBranch.address ||
                    composeLocationLabel(activeBranch.wilaya ?? '', activeBranch.city ?? '', lang) ||
                    t('agencyAddress')}
                  <span className="block mt-0.5 text-amber-700/80 dark:text-amber-300/80">
                    {t('branchLocationDesc')}
                  </span>
                </div>
              )}

              {/* Address / wilaya / postalCode line */}
              {(activeBranch.address || activeBranch.city || activeBranch.wilaya || activeBranch.postalCode) && (
                <div className="flex items-start gap-2 text-sm text-muted-foreground">
                  <MapPin className="h-4 w-4 flex-shrink-0 mt-0.5" />
                  <span className="min-w-0">
                    {[
                      activeBranch.address,
                      composeLocationLabel(activeBranch.wilaya ?? '', activeBranch.city ?? '', lang),
                      activeBranch.postalCode,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </div>
              )}

              {/* Branch phone */}
              {activeBranch.phone && (
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Phone className="h-4 w-4 flex-shrink-0" />
                  <span dir="ltr">{activeBranch.phone}</span>
                </div>
              )}

              {/* Active counters count */}
              {activeBranchCounters !== null && (
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Monitor className="h-4 w-4 flex-shrink-0" />
                  <span>{t('branchCounters', { n: String(activeBranchCounters) })}</span>
                </div>
              )}
            </CardContent>
          </Card>
        </motion.div>
      )}

      {/* Agency Info Card with Hero Banner */}
      <motion.div
        initial={{ opacity: 0, y: 15 }}
        animate={{ opacity: 1, y: 0 }}
      >
        <Card className="border-0 shadow-sm overflow-hidden bg-white dark:bg-gray-900/80 dark:border-gray-800/50 dark:backdrop-blur-sm dark:shadow-gray-900/50">
          {/* Hero Banner with gradient overlay — Task 31-A: overflow-hidden
              removed so the logo overhang (-bottom-12) is not clipped in
              half; the parent Card's overflow-hidden still clips the
              decorative circles. */}
          <div className="h-36 bg-gradient-to-br from-emerald-500 via-teal-500 to-emerald-600 relative">
            {/* Gradient overlay */}
            <div className="absolute inset-0 hero-gradient-overlay" />
            {/* Decorative elements */}
            <div className="absolute -top-8 -end-8 h-32 w-32 rounded-full bg-white/10 blur-sm" />
            <div className="absolute bottom-0 -start-6 h-24 w-24 rounded-full bg-white/5" />
            <div className="absolute top-4 end-6 flex items-center gap-2">
              {/* Open/Closed status indicator with animated dot */}
              {isCurrentlyOpen !== null && (
                <Badge className={`text-xs px-2.5 py-1 ${
                  isCurrentlyOpen
                    ? 'bg-emerald-400/20 text-white border-emerald-400/30'
                    : 'bg-red-400/20 text-white border-red-400/30'
                }`}>
                  <span className={`h-2 w-2 rounded-full me-1.5 inline-block ${isCurrentlyOpen ? 'bg-emerald-300 status-dot-blink' : 'bg-red-300'}`} />
                  {isCurrentlyOpen ? t('openNow') : t('closed')}
                </Badge>
              )}
              {/* Queue Status Badge — Task 37: renders the REAL queue state
                  (paused / closed / active) instead of a hardcoded
                  "Queue Active". When the payload carries no isQueueOpen
                  (older desktop builds), the legacy always-active badge is
                  preserved. */}
              {profile?.queuePaused === true ? (
                <Badge className="bg-amber-400/20 text-white border-amber-400/30 text-xs px-2.5 py-1">
                  <motion.span
                    animate={{ scale: [1, 1.2, 1] }}
                    transition={{ duration: 2, repeat: Infinity, ease: 'easeInOut' }}
                    className="inline-flex items-center gap-1"
                  >
                    <Radio className="h-3 w-3" />
                    {t('queuePaused')}
                  </motion.span>
                </Badge>
              ) : profile?.isQueueOpen === false ? (
                <Badge className="bg-red-400/20 text-white border-red-400/30 text-xs px-2.5 py-1">
                  <motion.span
                    animate={{ scale: [1, 1.2, 1] }}
                    transition={{ duration: 2, repeat: Infinity, ease: 'easeInOut' }}
                    className="inline-flex items-center gap-1"
                  >
                    <Radio className="h-3 w-3" />
                    {t('queueClosed')}
                  </motion.span>
                </Badge>
              ) : (
                <Badge className="bg-white/20 text-white border-white/30 text-xs px-2.5 py-1">
                  <motion.span
                    animate={{ scale: [1, 1.2, 1] }}
                    transition={{ duration: 2, repeat: Infinity, ease: 'easeInOut' }}
                    className="inline-flex items-center gap-1"
                  >
                    <Radio className="h-3 w-3" />
                    {t('queueActive') || 'Queue Active'}
                  </motion.span>
                </Badge>
              )}
            </div>
            <div className="absolute -bottom-12 start-5">
              {/* Animated agency logo/icon with floating animation */}
              <motion.div
                animate={{ y: [0, -4, 0] }}
                transition={{ duration: 3, repeat: Infinity, ease: 'easeInOut' }}
                className="h-24 w-24 rounded-2xl bg-white dark:bg-gray-800 shadow-lg flex items-center justify-center border-4 border-white dark:border-gray-800"
              >
                {profile?.logoUrl ? (
                  <img
                    src={getProxiedUrl(profile.logoUrl)}
                    alt="Logo"
                    className="h-full w-full object-contain"
                  />
                ) : (
                  <Building2 className="h-8 w-8 text-emerald-600" />
                )}
              </motion.div>
            </div>
            {editMode && (
              <>
                <input
                  ref={logoInputRef}
                  type="file"
                  accept=".jpg,.jpeg,.png,.svg,.webp"
                  onChange={handleLogoPick}
                  className="hidden"
                />
                <Button
                  size="sm"
                  className="absolute bottom-3 end-3 bg-white/20 text-white border-white/30 hover:bg-white/30 rounded-lg"
                  onClick={() => logoInputRef.current?.click()}
                >
                  <Camera className="h-4 w-4 me-1.5" />
                  {t('uploadLogo')}
                </Button>
              </>
            )}
          </div>

          <CardContent className="pt-16 p-5 space-y-4">
            {editMode ? (
              <div className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label>{t('agencyName')} (EN)</Label>
                    <Input
                      value={profile?.name ?? ''}
                      onChange={(e) => updateField('name', e.target.value)}
                      className="h-11 rounded-xl border-gray-200 dark:border-gray-700 focus:border-emerald-400 focus:ring-2 focus:ring-emerald-500/20"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label>{t('agencyName')} (AR)</Label>
                    <Input
                      value={profile?.nameAr ?? ''}
                      onChange={(e) => updateField('nameAr', e.target.value)}
                      className="h-11 rounded-xl border-gray-200 dark:border-gray-700 focus:border-emerald-400 focus:ring-2 focus:ring-emerald-500/20"
                      dir="rtl"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label>{t('agencyName')} (FR)</Label>
                    <Input
                      value={profile?.nameFr ?? ''}
                      onChange={(e) => updateField('nameFr', e.target.value)}
                      className="h-11 rounded-xl border-gray-200 dark:border-gray-700 focus:border-emerald-400 focus:ring-2 focus:ring-emerald-500/20"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label>{t('agencyCategory')}</Label>
                    {/* Task 42 — shared picker (compact trigger opens the searchable
                        25-built-in + custom-fields dialog); value shape unchanged.
                        Task 5-b — onChange also re-scopes the specialty selection. */}
                    <AgencyCategorySelect
                      variant="compact"
                      value={profile?.category ?? ''}
                      onChange={handleProfileCategoryChange}
                      disabled={saving}
                    />
                  </div>
                  {/* Task 5 — Algeria location selectors. Initialized from the
                      agency's stored wilaya/city; a stored city that does not
                      belong to the selected wilaya starts unselected. */}
                  <div className="space-y-2">
                    <Label>{t('location.wilaya' as any)}</Label>
                    <WilayaSelect
                      value={profile?.wilaya ?? ''}
                      onValueChange={(code) => {
                        if (code === profile?.wilaya) return;
                        lastWilayaEditAtRef.current = Date.now(); // r21-5 — user-driven wilaya change
                        updateField('wilaya', code);
                        // Dependent list — the commune must belong to the
                        // newly selected wilaya, so reset it.
                        updateField('city', '');
                      }}
                      lang={lang}
                      placeholder={t('location.selectWilaya' as any)}
                      id="profile-wilaya"
                      aria-label={t('location.wilaya' as any)}
                      disabled={saving}
                      triggerClassName="h-11 rounded-xl border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 data-[state=open]:border-emerald-400 focus-visible:border-emerald-400 focus-visible:ring-emerald-500/20"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label>{t('location.commune' as any)}</Label>
                    <CommuneSelect
                      wilayaCode={profile?.wilaya ?? ''}
                      value={selectedCommune}
                      onValueChange={(name) => updateField('city', name)}
                      lang={lang}
                      placeholder={t('location.selectCommune' as any)}
                      id="profile-commune"
                      aria-label={t('location.commune' as any)}
                      disabled={saving}
                      triggerClassName="h-11 rounded-xl border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 data-[state=open]:border-emerald-400 focus-visible:border-emerald-400 focus-visible:ring-emerald-500/20"
                    />
                  </div>
                  <div className="space-y-2 sm:col-span-2">
                    <Label>{t('agencyAddress')}</Label>
                    <Input
                      value={profile?.address ?? ''}
                      onChange={(e) => updateField('address', e.target.value)}
                      className="h-11 rounded-xl border-gray-200 dark:border-gray-700 focus:border-emerald-400 focus:ring-2 focus:ring-emerald-500/20"
                    />
                    {/* r26 — explicit GPS auto-fill (user request): fills
                        address/wilaya/commune/zip + pins the location card. */}
                    <div className="flex justify-end">
                      <GpsAddressButton onFilled={handleProfileGpsOutcome} />
                    </div>
                  </div>
                  <div className="space-y-2">
                    <Label>{t('agencyPhone')}</Label>
                    <Input
                      value={profile?.phone ?? ''}
                      onChange={(e) => updateField('phone', e.target.value)}
                      className="h-11 rounded-xl border-gray-200 dark:border-gray-700 focus:border-emerald-400 focus:ring-2 focus:ring-emerald-500/20"
                    />
                    {/* 0.6.54 — one-tap picker for the ALLOWED numbers: the
                        owner's and the active staff's own numbers (a dedicated
                        number typed freely is equally valid). The server
                        rejects any other user's number with a clear 409. */}
                    {(() => {
                      const ownerChip = phoneOptions?.owner && phoneOptions.owner.phone !== profile?.phone ? phoneOptions.owner : null;
                      const staffChips = (phoneOptions?.staff ?? []).filter((s) => s.phone && s.phone !== profile?.phone);
                      if (!ownerChip && staffChips.length === 0) return null;
                      return (
                        <div className="pt-1 space-y-1.5">
                          <p className="text-[11px] leading-snug text-muted-foreground">{t('agencyPhoneOptionsHint')}</p>
                          <div className="flex flex-wrap gap-1.5">
                            {ownerChip && (
                              <button
                                type="button"
                                onClick={() => updateField('phone', ownerChip.phone)}
                                disabled={saving}
                                className="inline-flex min-h-[32px] items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700 transition-colors hover:bg-emerald-100 dark:border-emerald-800/60 dark:bg-emerald-950/30 dark:text-emerald-300 dark:hover:bg-emerald-900/40 disabled:opacity-50"
                                title={ownerChip.name}
                              >
                                <Phone className="h-3 w-3 shrink-0" aria-hidden="true" />
                                <span className="max-w-[110px] truncate">{ownerChip.name}</span>
                                <span dir="ltr" className="font-mono">{ownerChip.phone}</span>
                              </button>
                            )}
                            {staffChips.map((s) => (
                              <button
                                key={s.phone}
                                type="button"
                                onClick={() => updateField('phone', s.phone)}
                                disabled={saving}
                                className="inline-flex min-h-[32px] items-center gap-1.5 rounded-full border border-gray-200 bg-gray-50 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-800/60 dark:hover:bg-gray-800 disabled:opacity-50"
                                title={s.name}
                              >
                                <Phone className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                                <span className="max-w-[110px] truncate">{s.name}</span>
                                <span dir="ltr" className="font-mono">{s.phone}</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                  <div className="space-y-2">
                    <Label>{t('agencyEmail')}</Label>
                    <Input
                      type="email"
                      value={profile?.email ?? ''}
                      onChange={(e) => updateField('email', e.target.value)}
                      className="h-11 rounded-xl border-gray-200 dark:border-gray-700 focus:border-emerald-400 focus:ring-2 focus:ring-emerald-500/20"
                    />
                  </div>
                </div>
                {/* Task 5-b — Specialties the agency serves: chips of ALL active
                    specialties for the CURRENT profile category, multi-select
                    (aria-pressed pattern like the repo's other chip pickers).
                    Empty selection = all specialties apply. Persisted through
                    the same Save button (specialtyIds in the PATCH payload). */}
                <div className="space-y-2">
                  <Label>{t('specialtiesLabel')}</Label>
                  {profileSpecialtyOptions.length === 0 ? (
                    <p className="text-xs text-muted-foreground">{t('specialtyAll')}</p>
                  ) : (
                    <>
                      <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('specialtiesLabel')}>
                        {profileSpecialtyOptions.map((spec) => {
                          const selected = (profile?.specialtyIds ?? []).includes(spec.id);
                          return (
                            <button
                              key={spec.id}
                              type="button"
                              aria-pressed={selected}
                              onClick={() => toggleProfileSpecialty(spec.id)}
                              disabled={saving}
                              className={`px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors min-h-[36px] ${
                                selected
                                  ? 'bg-emerald-600 text-white border-emerald-600 hover:bg-emerald-700'
                                  : 'bg-background text-foreground border-border hover:bg-muted'
                              }`}
                            >
                              {localizeSpecialtyName(spec, lang)}
                            </button>
                          );
                        })}
                      </div>
                      {(profile?.specialtyIds ?? []).length === 0 && (
                        <p className="text-xs text-muted-foreground">{t('specialtyAll')}</p>
                      )}
                    </>
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <h2 className="text-xl font-bold text-foreground">{profile?.name}</h2>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400">
                    {getCategoryLabel(profile?.category ?? '')}
                  </span>
                  {/* Task 5-b — served specialties (resolved names from the GET
                      payload) rendered as small chips next to the category. */}
                  {(profile?.specialties?.length ?? 0) > 0 && (
                    <span className="text-[10px] font-semibold text-muted-foreground">{t('specialtiesLabel')}:</span>
                  )}
                  {(profile?.specialties ?? []).map((spec) => (
                    <span
                      key={spec.id}
                      className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-teal-50 dark:bg-teal-900/30 text-teal-700 dark:text-teal-400 border border-teal-200/70 dark:border-teal-800"
                    >
                      {localizeSpecialtyName(spec, lang)}
                    </span>
                  ))}
                </div>
                <Separator />
                <div className="space-y-2.5">
                  <div className="flex items-center gap-3 text-sm">
                    <MapPin className="h-4 w-4 text-muted-foreground flex-shrink-0" />
                    <span className="text-muted-foreground">{profile?.address}</span>
                  </div>
                  {/* Task 5 — composed Algeria location (wilaya · commune) */}
                  {composeLocationLabel(profile?.wilaya ?? '', selectedCommune, lang) && (
                    <div className="flex items-center gap-3 text-sm">
                      <MapPin className="h-4 w-4 text-emerald-600 dark:text-emerald-400 flex-shrink-0" />
                      <span className="text-muted-foreground">
                        {composeLocationLabel(profile?.wilaya ?? '', selectedCommune, lang)}
                      </span>
                    </div>
                  )}
                  <div className="flex items-center gap-3 text-sm">
                    <Phone className="h-4 w-4 text-muted-foreground flex-shrink-0" />
                    <span className="text-muted-foreground">{profile?.phone}</span>
                  </div>
                  {profile?.email && (
                    <div className="flex items-center gap-3 text-sm">
                      <Mail className="h-4 w-4 text-muted-foreground flex-shrink-0" />
                      <span className="text-muted-foreground">{profile.email}</span>
                    </div>
                  )}
                  <div className="flex items-center gap-3 text-sm">
                    <Clock className="h-4 w-4 text-muted-foreground flex-shrink-0" />
                    <span className="text-muted-foreground">{t('workingHours')}: {profile?.workingHoursStart || '08:00'} - {profile?.workingHoursEnd || '17:00'}</span>
                  </div>
                  {profile?.workingDays && (
                    <div className="flex items-center gap-3 text-sm">
                      <CalendarDays className="h-4 w-4 text-muted-foreground flex-shrink-0" />
                      <span className="text-muted-foreground">{t('workingDays')}: {formatWorkingDays(profile.workingDays, lang)}</span>
                    </div>
                  )}
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      </motion.div>

      {/* Task 51-b — Location card (spec §31): saved location + marker +
          agency name/address; editable via the picker in edit mode and
          persisted by the same Save button. Verified badge per spec §35. */}
      <motion.div
        initial={{ opacity: 0, y: 15 }}
        animate={{ opacity: 1, y: 0 }}
      >
        <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 dark:border-gray-800/50 dark:backdrop-blur-sm dark:shadow-gray-900/50">
          <CardHeader className="pb-3">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="text-base flex items-center gap-2">
                <MapPin className="h-4 w-4 text-emerald-600" />
                {t('maps.location')}
              </CardTitle>
              {profile?.locationVerified === 'VERIFIED' ? (
                <Badge className="text-[10px] px-2 py-0.5 bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800">
                  <BadgeCheck className="h-3 w-3 me-1" />
                  {t('maps.locationVerified')}
                </Badge>
              ) : profile?.locationVerified ? (
                <Badge variant="outline" className="text-[10px] px-2 py-0.5 text-muted-foreground">
                  {t('maps.locationUnverified')}
                </Badge>
              ) : null}
            </div>
          </CardHeader>
          <CardContent className="space-y-3">
            {editMode ? (
              <MapLocationPicker
                value={{ latitude: profile?.latitude ?? null, longitude: profile?.longitude ?? null }}
                onChange={handleLocationChange}
                onLocationSource={handleLocationSource}
                addressFields={{ onDetected: handleGpsDetectedAddress }}
                height={340}
              />
            ) : (
              <AgencyLocationMap
                agency={{
                  latitude: profile?.latitude ?? null,
                  longitude: profile?.longitude ?? null,
                  name: profile?.name ?? '',
                  address: profile?.address ?? null,
                  city: composeLocationLabel(profile?.wilaya ?? '', selectedCommune, lang) || null,
                }}
                height={220}
              />
            )}
            {/* Postal code (spec §27/§30 — editable, saved with the profile) */}
            <div className="space-y-2">
              <Label className="text-sm font-medium">{t('maps.postalCode')}</Label>
              <Input
                value={profile?.postalCode ?? ''}
                onChange={(e) => {
                  const value = e.target.value;
                  updateField('postalCode', value);
                  // Task 2-c — manual zip edit → related fields auto-update
                  // (parity with the create-agency wizard): an Algerian postal
                  // code's first TWO digits ARE the wilaya code, so a valid
                  // 01-58 prefix (once at least two characters exist) switches
                  // the wilaya and resets the dependent commune so the pair
                  // stays coherent.
                  if (editMode && value.trim().length >= 2) {
                    const prefix = normalizeWilayaInput(value.slice(0, 2));
                    if (WILAYA_CODE_REGEX.test(prefix) && prefix !== (profile?.wilaya ?? '')) {
                      lastWilayaEditAtRef.current = Date.now(); // r21-5 — zip cascade = user-driven
                      updateField('wilaya', prefix);
                      updateField('city', '');
                    }
                  }
                }}
                disabled={!editMode || saving}
                dir="ltr"
                maxLength={10}
                placeholder="28019"
                className="h-11 rounded-xl border-gray-200 dark:border-gray-700 focus:border-emerald-400 focus:ring-2 focus:ring-emerald-500/20 disabled:opacity-70"
              />
            </div>
          </CardContent>
        </Card>
      </motion.div>

      {/* QR Code / Agency Code */}
      <motion.div
        initial={{ opacity: 0, y: 15 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.05 }}
      >
        <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 dark:border-gray-800/50 dark:backdrop-blur-sm dark:shadow-gray-900/50">
          <CardHeader className="pb-3">
            <CardTitle className="text-base flex items-center gap-2">
              <QrCode className="h-4 w-4 text-emerald-600" />
              {t('generateQR')}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex flex-col sm:flex-row items-center gap-5">
              {/* QR Code Image — generated client-side (offline-safe) */}
              <div className="h-32 w-32 rounded-xl bg-white dark:bg-gray-900 flex items-center justify-center border-2 border-gray-200 dark:border-gray-700 shadow-sm flex-shrink-0 overflow-hidden">
                {qrLoading ? (
                  <Loader2 className="h-8 w-8 text-emerald-600 animate-spin" />
                ) : qrDataUrl ? (
                  <img src={qrDataUrl} alt={`QR code — agency ${profile?.code || ''}`} className="h-full w-full object-contain p-2" />
                ) : (
                  <QrCode className="h-10 w-10 text-muted-foreground" />
                )}
              </div>

              <div className="flex-1 text-center sm:text-start">
                <p className="text-sm font-medium text-foreground mb-1">{t('agencyCode')}</p>
                <p className="text-2xl font-mono font-bold text-emerald-700 dark:text-emerald-400 mb-1" dir="ltr">
                  {profile?.code || t('notAvailable')}
                </p>
                <p className="text-xs text-muted-foreground mb-3">
                  {t('shareCodeText')}
                </p>
                <div className="flex items-center gap-2 justify-center sm:justify-start">
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-9 rounded-lg text-xs"
                    onClick={handleCopyLink}
                  >
                    <Copy className="h-3.5 w-3.5 me-1.5" />
                    {t('copyLink')}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-9 rounded-lg text-xs"
                    onClick={handleDownloadQr}
                    disabled={!qrDataUrl}
                  >
                    <Download className="h-3.5 w-3.5 me-1.5" />
                    {t('downloadQr')}
                  </Button>
                </div>
              </div>
            </div>
          </CardContent>
        </Card>
      </motion.div>

      {/* Share & Social Section */}
      <motion.div
        initial={{ opacity: 0, y: 15 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.1 }}
      >
        <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 dark:border-gray-800/50 dark:backdrop-blur-sm dark:shadow-gray-900/50">
          <CardHeader className="pb-3">
            <CardTitle className="text-base flex items-center gap-2">
              <Share2 className="h-4 w-4 text-emerald-600" />
              {t('shareAgency')}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex items-center justify-center gap-4">
              {/* WhatsApp */}
              <motion.button
                whileHover={{ scale: 1.1, y: -2 }}
                whileTap={{ scale: 0.95 }}
                onClick={handleShareWhatsApp}
                className="h-12 w-12 rounded-full bg-green-500 hover:bg-green-600 text-white flex items-center justify-center shadow-md shadow-green-500/25 transition-colors"
                title={t('shareOnWhatsApp')}
              >
                <MessageCircle className="h-5 w-5" />
              </motion.button>
              {/* Telegram */}
              <motion.button
                whileHover={{ scale: 1.1, y: -2 }}
                whileTap={{ scale: 0.95 }}
                onClick={handleShareTelegram}
                className="h-12 w-12 rounded-full bg-blue-500 hover:bg-blue-600 text-white flex items-center justify-center shadow-md shadow-blue-500/25 transition-colors"
                title={t('shareOnTelegram')}
              >
                <Send className="h-5 w-5" />
              </motion.button>
              {/* Facebook */}
              <motion.button
                whileHover={{ scale: 1.1, y: -2 }}
                whileTap={{ scale: 0.95 }}
                onClick={handleShareFacebook}
                className="h-12 w-12 rounded-full bg-blue-700 hover:bg-blue-800 text-white flex items-center justify-center shadow-md shadow-blue-700/25 transition-colors"
                title={t('shareOnFacebook')}
              >
                <BadgeCheck className="h-5 w-5" />
              </motion.button>
            </div>
            {/* Copy Link Button */}
            <div className="mt-4 flex items-center justify-center gap-3">
              <Button
                variant="outline"
                className="h-10 rounded-xl text-sm font-medium border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-900/20 gap-2"
                onClick={handleCopyLink}
              >
                <Copy className="h-4 w-4" />
                {t('copyLink')}
              </Button>
            </div>
          </CardContent>
        </Card>
      </motion.div>

      {/* Task 2-d — logo preview: confirm here actually uploads + swaps the old file */}
      <ImageUploadPreviewDialog
        open={logoPreviewOpen}
        onOpenChange={(open) => { if (!open) closeLogoPreview(); }}
        previewUrl={pendingLogoUrl ?? ''}
        shape="rounded"
        title={t('imagePreviewTitle')}
        description={t('imagePreviewDesc')}
        confirmLabel={t('confirm')}
        cancelLabel={t('cancel')}
        loading={logoUploading}
        onConfirm={handleLogoPreviewConfirm}
      />
    </div>
  );
}
