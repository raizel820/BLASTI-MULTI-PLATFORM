'use client';

import { useState, useEffect, useRef } from 'react';
import { useLanguage } from '@/hooks/use-language';
import { apiErrorText } from '@/lib/api-error-i18n';
// 0.6.16 — revalidate view data when the app resumes to the foreground
import { useResumeRefresh } from '@/lib/resume-refresh';
import type { TranslationKeys } from '@/i18n';
import { unwrapListPayload } from '@/lib/list-payload';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Slider } from '@/components/ui/slider';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogTrigger,
  DialogFooter,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Settings,
  Plus,
  Trash2,
  Edit3,
  Loader2,
  Save,
  Clock,
  Users,
  ChevronDown,
  AlertTriangle,
  LogOut,
  Shield,
  Gauge,
  Info,
  Briefcase,
  Copy,
  RefreshCw,
  CheckCircle2,
  Key,
  MapPin,
  MessageSquare,
  ArrowRight,
  Building2,
  Fingerprint,
  ScrollText,
} from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { toast } from 'sonner';
import { BiometricSettingsCard } from '@/components/shared/biometric-settings';
import { AppUpdateSettingsCard } from '@/components/shared/app-update-settings-card';
import { AccountUidChip, ManualLogUpload } from '@/components/shared/account-log-tools';
// Task 83-b — agency location editor (map picker + Algeria address selectors).
import { MapLocationPicker } from '@/components/shared/map/map-location-picker';
// r26 — explicit GPS auto-fill for the settings location section (user request).
import { GpsAddressButton, type GpsFillOutcome } from '@/components/shared/map/gps-address-button';
import {
  findWilayaCodeByGeocodeName,
  matchCommuneInWilaya,
} from '@/lib/map/gps-field-matching';
import type { GeocodeComponents } from '@/lib/map';
import { WilayaSelect, CommuneSelect } from '@/components/shared/algeria-location-selects';
import { findWilayaByCode, findWilayaCentroid } from '@/lib/algeria-locations';
// r21-5 — map-follows-inputs: the wilaya→centroid jump is debounced.
import { useDebounce } from '@/hooks/use-debounce';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { useAppStore } from '@/store/use-app-store';
import { StaffPermissionsEditor, parsePermissions } from '@/components/shared/staff-permissions-editor';
import { apiFetch } from '@/lib/api-fetch';
// Task 2-c-2 — manual full data resync (shared: web + Capacitor mobile + Electron desktop).
import { FullResyncButton } from '@/components/shared/full-resync-button';
// 0.6.129 — ACCOUNT preferences (language, notification channel, turn-alert
// reminder + SMS) for the signed-in owner/staff account: the personal
// settings the first-session welcome dialog configures had no settings-page
// surface for agency accounts until now.
import { OwnerAccountPreferences } from '@/components/agency/owner-account-preferences';

interface AgencyService {
  id: string;
  name: string;
  nameAr?: string;
  nameFr?: string;
  prefix: string;
  price?: number | null;
  durationMinutes?: number | null;
  priority?: number;
}

interface AgencySettingsData {
  avgServiceTime: number;
  maxReservations: number;
  isQueueOpen: boolean;
  services: AgencyService[];
  workingHoursStart: string;
  workingHoursEnd: string;
  autoPauseWhenFull: boolean;
  kioskModeEnabled: boolean;
  sponsorSms: boolean;
  smsBalance: number;
}

// Task 37: read-only branch summary rendered inside the settings page (the
// full CRUD lives in the dedicated Branches view).
interface BranchSummary {
  id: string;
  name: string;
  nameAr?: string | null;
  nameFr?: string | null;
  address?: string | null;
  phone?: string | null;
  isActive: boolean;
  isMain: boolean;
  _count?: { counters?: number; staff?: number };
}

interface SettingsSection {
  id: string;
  icon: React.ElementType;
  titleKey: string;
  danger?: boolean;
}

// r21-5 — official two-digit ANI wilaya codes 01-58 (client-side copy of
// the create-agency-form regex; used by the zip→wilaya cascade + centroid
// follow inside the location section).
const LOC_WILAYA_CODE_REGEX = /^(0[1-9]|[1-4][0-9]|5[0-8])$/;

const SECTIONS: SettingsSection[] = [
  { id: 'general', icon: Info, titleKey: 'settings' },
  // Task 83-b — agency-level canonical location (map picker + address).
  { id: 'location', icon: MapPin, titleKey: 'locationSettings' },
  // v0.6.53 — billing/legal identity block (NIF/NIS/RIB/RC/... invoices only).
  { id: 'legal', icon: ScrollText, titleKey: 'legalInfoSection' },
  { id: 'hours', icon: Clock, titleKey: 'workingHours' },
  { id: 'services', icon: Settings, titleKey: 'manageServices' },
  { id: 'capacity', icon: Gauge, titleKey: 'queueCapacity' },
  { id: 'staff', icon: Users, titleKey: 'staffManagement' },
  { id: 'branches', icon: MapPin, titleKey: 'branchManagement' },
  { id: 'sms', icon: MessageSquare, titleKey: 'smsBalanceConfig' },
  { id: 'security', icon: Fingerprint, titleKey: 'security' },
  { id: 'danger', icon: AlertTriangle, titleKey: 'deleteAccount', danger: true },
];

export function AgencySettings() {
  const { user, logout } = useAppStore();
  const { t, lang } = useLanguage();
  // 0.6.16 — resume revalidation nonce (see lib/resume-refresh.ts).
  const [resumeNonce, setResumeNonce] = useState(0);
  useResumeRefresh(() => setResumeNonce((n) => n + 1));
  const [settings, setSettings] = useState<AgencySettingsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>({
    general: true,
    location: true,
    legal: true,
    hours: true,
    services: true,
    capacity: true,
    staff: false,
    sms: false,
    security: false,
    danger: false,
  });
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const originalSettingsRef = useRef<AgencySettingsData | null>(null);

  // Staff state
  const [staffList, setStaffList] = useState<Array<{ id: string; role: string; joinedAt: string; isActive: boolean; permissions?: string | Record<string, boolean> | null; user: { username: string; fullName: string; role: string; isActive: boolean } }>>([]);
  const [staffLoading, setStaffLoading] = useState(false);
  const [addStaffOpen, setAddStaffOpen] = useState(false);
  const [addStaffLoading, setAddStaffLoading] = useState(false);
  // Create staff form state
  const [newStaffUsername, setNewStaffUsername] = useState('');
  const [newStaffFullName, setNewStaffFullName] = useState('');
  const [newStaffPassword, setNewStaffPassword] = useState('');
  const [newStaffRole, setNewStaffRole] = useState<'STAFF' | 'MANAGER'>('STAFF');
  // Task 37: staff accounts must be linked to a branch (mirrors the
  // agency-employees dialog) — required select fed by the branches GET.
  const [newStaffBranchId, setNewStaffBranchId] = useState('');
  const [newStaffBranchError, setNewStaffBranchError] = useState(false);

  // Task 37: read-only branches summary + plan capacity cap state
  const [branchList, setBranchList] = useState<BranchSummary[]>([]);
  const [branchesLoading, setBranchesLoading] = useState(false);
  // number > 0 = hard cap, -1 = unlimited, null = unknown (fail open, no UI hint)
  const [planCapacityCap, setPlanCapacityCap] = useState<number | null>(null);
  const [capacityWarning, setCapacityWarning] = useState(false);

  // Staff credentials dialog state
  const [credentialsDialogOpen, setCredentialsDialogOpen] = useState(false);
  const [createdCredentials, setCreatedCredentials] = useState<{ username: string; password: string } | null>(null);
  const [credentialsCopied, setCredentialsCopied] = useState(false);

  // Edit staff state
  const [editStaffOpen, setEditStaffOpen] = useState(false);
  const [editingStaffId, setEditingStaffId] = useState<string | null>(null);
  const [editFullName, setEditFullName] = useState('');
  const [editIsActive, setEditIsActive] = useState(true);
  const [editRole, setEditRole] = useState<'STAFF' | 'MANAGER'>('STAFF');
  const [editStaffLoading, setEditStaffLoading] = useState(false);
  const [editPermissions, setEditPermissions] = useState<ReturnType<typeof parsePermissions> | null>(null);

  // Dialog state
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingService, setEditingService] = useState<AgencyService | null>(null);
  const [svcName, setSvcName] = useState('');
  const [svcNameAr, setSvcNameAr] = useState('');
  const [svcNameFr, setSvcNameFr] = useState('');
  const [svcPrefix, setSvcPrefix] = useState('');
  // Task C — service price (DZD); required when the admin policy enforces it
  const [svcPrice, setSvcPrice] = useState('');
  const [priceRequired, setPriceRequired] = useState(false);
  // P2-10 — per-service duration estimate + queue priority
  const [svcDuration, setSvcDuration] = useState('');
  const [svcPriority, setSvcPriority] = useState('0');

  // ─── Task 83-b — Location section state (agency-level canonical location).
  // GET /api/agency/settings carries NO location fields, so the section loads
  // the Agency row values from GET /api/agency/profile (address/city/wilaya/
  // postalCode/latitude/longitude per Task 51) and PATCHes them back there.
  const [locAddress, setLocAddress] = useState('');
  const [locWilaya, setLocWilaya] = useState('');
  const [locCommune, setLocCommune] = useState('');
  const [locPostalCode, setLocPostalCode] = useState('');
  const [locLatitude, setLocLatitude] = useState<number | null>(null);
  const [locLongitude, setLocLongitude] = useState<number | null>(null);
  // Fresh-pick marker this session (drives the provenance pair on save).
  const [locSource, setLocSource] = useState<'GOOGLE' | 'OPENFREEMAP' | 'DEVICE_GPS' | null>(null);
  // Snapshot of the server's lat/lng at load time — the pair goes out only
  // when either changed (never re-stamp locationUpdatedAt for a no-op save;
  // null snapshot = profile never loaded → save must not clear anything).
  const [locOriginal, setLocOriginal] = useState<{ latitude: number | null; longitude: number | null } | null>(null);
  const [locSaving, setLocSaving] = useState(false);
  // r21-5 — map-follows-inputs: a USER-driven wilaya change (select or the
  // zip-prefix cascade) re-centers the location pin on the wilaya seat
  // centroid after a short debounce. Ordering stamps mirror the create-
  // agency wizard: server-loaded values never trigger the jump and a pin
  // placed after the wilaya edit wins.
  const lastLocWilayaEditAtRef = useRef<number | null>(null);
  const lastLocPinAtRef = useRef<number | null>(null);
  const prevLocCentroidWilayaRef = useRef<string>('');
  const debouncedLocWilaya = useDebounce(locWilaya, 400);

  // ─── v0.6.53 — Legal Information section state (billing/invoice identity).
  // Same GET/PUT(PATCH) /api/agency/profile flow as the location section:
  // nullable strings, loaded once and saved explicitly. `legalRcType` is a
  // LOCAL toggle only (the Agency model has no such column) — it just
  // relabels the RC input; default 'RC', never persisted.
  const [legalNif, setLegalNif] = useState('');
  const [legalNis, setLegalNis] = useState('');
  const [legalRib, setLegalRib] = useState('');
  const [legalRc, setLegalRc] = useState('');
  const [legalRcType, setLegalRcType] = useState<'RC' | 'AUTO_ENTREPRENEUR'>('RC');
  const [legalServicePhone, setLegalServicePhone] = useState('');
  const [legalName, setLegalName] = useState('');
  const [legalAddress, setLegalAddress] = useState('');
  const [legalSaving, setLegalSaving] = useState(false);

  useEffect(() => {
    const code = (debouncedLocWilaya || '').trim();
    const prev = prevLocCentroidWilayaRef.current;
    prevLocCentroidWilayaRef.current = code;
    if (code === prev) return; // not a wilaya change
    if (lastLocWilayaEditAtRef.current == null) return; // server-loaded value — keep the saved pin
    if (lastLocPinAtRef.current != null && lastLocPinAtRef.current > lastLocWilayaEditAtRef.current) {
      return; // the user fine-tuned the pin after this edit — never fight them
    }
    if (!LOC_WILAYA_CODE_REGEX.test(code)) return;
    const centroid = findWilayaCentroid(code);
    if (!centroid) return;
    setLocLatitude(centroid.lat);
    setLocLongitude(centroid.lng);
  }, [debouncedLocWilaya]);

  useEffect(() => {
    fetchSettings();
    fetchStaff();
    fetchBranches();
    fetchPlanCap();
    fetchProfileLocation();
    // resumeNonce — 0.6.16: refetch when the app resumes to the foreground.
  }, [resumeNonce]);

  // Task 37: no early return when the session user lacks agencyId — the APIs
  // (cloud + desktop local) resolve the agency from the session now. The
  // agencyId query param is only sent when the session actually has one.
  const fetchStaff = async () => {
    setStaffLoading(true);
    try {
      const params = user?.agencyId ? `?agencyId=${encodeURIComponent(user.agencyId)}` : '';
      const res = await apiFetch(`/api/agency/staff${params}`);
      if (res.ok) {
        const data = await res.json();
        // Task 45 root cause: apiClient's parseResponse auto-unwrap collapses
        // the local dual envelope { success, staff, data } to the RAW ARRAY —
        // `data.staff` on an array was always undefined (empty staff list on
        // desktop). Accept every envelope outcome.
        setStaffList(unwrapListPayload(data, ['staff']));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setStaffLoading(false);
    }
  };

  // Task 37: real branch summary for the settings page. Dual envelope
  // (cloud { branches } / local historically { data }) like agency-branches.
  const fetchBranches = async () => {
    setBranchesLoading(true);
    try {
      const params = user?.agencyId ? `?agencyId=${encodeURIComponent(user.agencyId)}` : '';
      const res = await apiFetch(`/api/agency/branches${params}`);
      if (res.ok) {
        const data = await res.json();
        // Task 45 root cause: same unwrap collapse as agency-branches — the
        // local dual envelope { success, branches, data } arrives as a raw
        // array and `data.branches ?? data.data` always read [].
        setBranchList(unwrapListPayload(data, ['branches', 'data']));
      }
    } catch {
      // silent — the summary section renders its empty state
    } finally {
      setBranchesLoading(false);
    }
  };

  // Task 37: resolve the current plan's capacity cap from the subscription
  // endpoint (availablePlans rows carry maxActiveReservations; currentPlan is
  // the tier name matching plan.name). Unknown plan → null → fail open.
  const fetchPlanCap = async () => {
    try {
      const params = user?.agencyId ? `?agencyId=${encodeURIComponent(user.agencyId)}` : '';
      const res = await apiFetch(`/api/agency/subscription${params}`);
      if (res.ok) {
        const data = await res.json();
        const plans: Array<{ name?: string; maxActiveReservations?: number }> = data.availablePlans ?? [];
        const current = String(data.currentPlan ?? '').toUpperCase();
        const match = plans.find((p) => (p.name ?? '').toUpperCase() === current);
        setPlanCapacityCap(
          typeof match?.maxActiveReservations === 'number' ? match.maxActiveReservations : null
        );
      }
    } catch {
      // silent — no cap info, the input stays unclamped (server still gates)
    }
  };

  // Task 83-b — load the agency's canonical location for the Location
  // section. Same ?agencyId param convention as the other fetches; the
  // payload is the Agency row (address/city/wilaya/postalCode/lat/lng).
  const fetchProfileLocation = async () => {
    try {
      const params = user?.agencyId ? `?agencyId=${encodeURIComponent(user.agencyId)}` : '';
      const res = await apiFetch(`/api/agency/profile${params}`);
      if (res.ok) {
        const data = await res.json();
        const p = (data && typeof data === 'object' ? data : {}) as {
          address?: string | null;
          city?: string | null;
          wilaya?: string | null;
          postalCode?: string | null;
          latitude?: number | null;
          longitude?: number | null;
          // v0.6.53 — billing/legal identity fields (same GET payload).
          legalNif?: string | null;
          legalNis?: string | null;
          legalRib?: string | null;
          legalRc?: string | null;
          legalServicePhone?: string | null;
          legalName?: string | null;
          legalAddress?: string | null;
        };
        setLocAddress(p.address ?? '');
        setLocWilaya(p.wilaya ?? '');
        setLocPostalCode(p.postalCode ?? '');
        // v0.6.53 — map the legal identity block into its section state.
        setLegalNif(p.legalNif ?? '');
        setLegalNis(p.legalNis ?? '');
        setLegalRib(p.legalRib ?? '');
        setLegalRc(p.legalRc ?? '');
        setLegalServicePhone(p.legalServicePhone ?? '');
        setLegalName(p.legalName ?? '');
        setLegalAddress(p.legalAddress ?? '');
        // r21-5 — server truth resets the map-follow stamps AND re-baselines
        // the centroid watcher: loading the saved agency location can never
        // yank its pin to a centroid.
        lastLocWilayaEditAtRef.current = null;
        lastLocPinAtRef.current = null;
        prevLocCentroidWilayaRef.current = (p.wilaya ?? '').trim();
        // The stored city counts as selected only when it belongs to the
        // stored wilaya's commune list (agency-profile convention) — a
        // legacy/mismatched city leaves the commune unselected.
        const wilaya = p.wilaya ? findWilayaByCode(p.wilaya) : undefined;
        const city =
          typeof p.city === 'string' &&
          !!wilaya?.communes.some((c) => c.name.toLowerCase() === p.city!.toLowerCase())
            ? p.city
            : '';
        setLocCommune(city);
        const lat = typeof p.latitude === 'number' ? p.latitude : null;
        const lng = typeof p.longitude === 'number' ? p.longitude : null;
        setLocLatitude(lat);
        setLocLongitude(lng);
        setLocOriginal({ latitude: lat, longitude: lng });
        setLocSource(null);
      }
    } catch {
      // silent — the section renders empty; locOriginal stays null so a
      // save can never clear values it never saw.
    }
  };

  // r26 — EXPLICIT GPS fill for the location settings section (user
  // request): an explicit button press overwrites the matched fields and
  // stamps DEVICE_GPS (→ VERIFIED on save, same contract as the profile);
  // COARSE fixes only move the pin (r21-5 honest-GPS policy).
  const handleGpsDetectedAddress = (components: GeocodeComponents) => {
    if (components.coarse) return;
    applyGpsComponents(components);
  };

  const applyGpsComponents = (c: {
    formatted: string | null;
    street: string | null;
    wilaya: string | null;
    city: string | null;
    postalCode: string | null;
  }) => {
    const text = c.formatted || c.street;
    if (text) setLocAddress(text);
    const code = findWilayaCodeByGeocodeName(c.wilaya);
    if (code && code !== locWilaya) {
      setLocWilaya(code);
      setLocCommune(''); // dependent list — reset the commune
    }
    const commune = matchCommuneInWilaya(code || locWilaya, c.city);
    if (commune) setLocCommune(commune);
    if (c.postalCode) setLocPostalCode(c.postalCode);
  };

  const handleSettingsGpsOutcome = (outcome: GpsFillOutcome) => {
    if (outcome.kind === 'OK') {
      applyGpsComponents(outcome.components);
      lastLocPinAtRef.current = Date.now();
      setLocLatitude(outcome.coords.lat);
      setLocLongitude(outcome.coords.lng);
      setLocSource('DEVICE_GPS');
    } else if (outcome.kind === 'COARSE') {
      lastLocPinAtRef.current = Date.now();
      setLocLatitude(outcome.coords.lat);
      setLocLongitude(outcome.coords.lng);
      setLocSource('DEVICE_GPS');
    }
  };

  // Task 83-b — save the agency location. lat/lng go out TOGETHER only when
  // either changed (server pair rule + locationUpdatedAt stamping); the
  // provenance pair rides along only on a fresh pick. wilaya/city are sent
  // as a coherent PAIR only (a lone/empty value is omitted — the server
  // keeps the stored one, matching the agency-profile save contract).
  const handleSaveLocation = async () => {
    setLocSaving(true);
    try {
      const payload: Record<string, unknown> = {};
      if (locOriginal) {
        // Only touch textual fields when the profile actually loaded —
        // a save against a failed load must never null-out stored values.
        payload.address = locAddress.trim() || null;
        payload.postalCode = locPostalCode.trim() || null;
        if (locWilaya && locCommune) {
          payload.wilaya = locWilaya;
          payload.city = locCommune;
        }
      }
      if (user?.agencyId) payload.agencyId = user.agencyId;
      const latChanged = (locLatitude ?? null) !== (locOriginal?.latitude ?? null);
      const lngChanged = (locLongitude ?? null) !== (locOriginal?.longitude ?? null);
      if (locOriginal && (latChanged || lngChanged)) {
        payload.latitude = locLatitude ?? null;
        payload.longitude = locLongitude ?? null;
        payload.locationSource = locSource ?? 'MANUAL';
        payload.locationVerified = locSource === 'DEVICE_GPS' ? 'VERIFIED' : 'UNVERIFIED';
      }
      const res = await apiFetch('/api/agency/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        toast.success(t('locationSaved'));
        // Re-sync with the server truth (also refreshes the lat/lng snapshot).
        fetchProfileLocation();
      } else {
        const data = await res.json().catch(() => null);
        toast.error(apiErrorText(data && data.error, lang, [t('locationSaveFailed'), t('locationSaveFailed'), t('locationSaveFailed')]));
      }
    } catch {
      toast.error(t('locationSaveFailed'));
    } finally {
      setLocSaving(false);
    }
  };

  // v0.6.53 — save the legal identity block. Follows the location save
  // contract exactly: PATCH /api/agency/profile (same handler as PUT),
  // trimmed empty values are sent as null ("clear this field"), agencyId
  // rides along when the session has one. On success the section re-syncs
  // with the server truth via fetchProfileLocation().
  const handleSaveLegalInfo = async () => {
    setLegalSaving(true);
    try {
      const payload: Record<string, unknown> = {
        legalNif: legalNif.trim() || null,
        legalNis: legalNis.trim() || null,
        legalRib: legalRib.trim() || null,
        legalRc: legalRc.trim() || null,
        legalServicePhone: legalServicePhone.trim() || null,
        legalName: legalName.trim() || null,
        legalAddress: legalAddress.trim() || null,
      };
      if (user?.agencyId) payload.agencyId = user.agencyId;
      const res = await apiFetch('/api/agency/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        toast.success(t('legalInfoSaved'));
        // Re-sync with the server truth (also refreshes the location block).
        fetchProfileLocation();
      } else {
        const data = await res.json().catch(() => null);
        toast.error(apiErrorText(data && data.error, lang, [t('error'), t('error'), t('error')]));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setLegalSaving(false);
    }
  };

  const resetStaffForm = () => {
    setNewStaffUsername('');
    setNewStaffFullName('');
    setNewStaffPassword('');
    setNewStaffRole('STAFF');
    setNewStaffBranchId('');
    setNewStaffBranchError(false);
  };

  // Task 37: clamp a capacity value against the plan cap (null = unknown →
  // pass through; -1 = unlimited → pass through). Returns the clamped value
  // and whether a clamp happened, so callers can toast.
  const clampCapacity = (value: number): { value: number; clamped: boolean } => {
    if (planCapacityCap === null || planCapacityCap === -1) return { value, clamped: false };
    if (value > planCapacityCap) return { value: planCapacityCap, clamped: true };
    return { value, clamped: false };
  };

  const openEditStaffDialog = (staff: { id: string; role: string; user: { fullName: string; isActive: boolean }; permissions?: string | Record<string, boolean> | null }) => {
    setEditingStaffId(staff.id);
    setEditFullName(staff.user.fullName);
    setEditIsActive(staff.user.isActive);
    setEditRole(staff.role === 'MANAGER' ? 'MANAGER' : 'STAFF');
    // Parse permissions from string or object
    const permStr = typeof staff.permissions === 'string' ? staff.permissions : staff.permissions ? JSON.stringify(staff.permissions) : null;
    setEditPermissions(parsePermissions(permStr));
    setEditStaffOpen(true);
  };

  const handleUpdateStaff = async () => {
    if (!editingStaffId || !editFullName.trim()) return;
    setEditStaffLoading(true);
    try {
      const res = await apiFetch(`/api/agency/staff/${editingStaffId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName: editFullName.trim(),
          isActive: editIsActive,
          role: editRole,
          permissions: editPermissions ?? undefined,
        }),
      });
      if (res.ok) {
        toast.success(t('success'));
        setEditStaffOpen(false);
        setEditingStaffId(null);
        fetchStaff();
      } else {
        const data = await res.json();
        toast.error(apiErrorText(data.error, lang, [t('error'), t('error'), t('error')]));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setEditStaffLoading(false);
    }
  };

  const handleToggleStaffActive = async (staffId: string, currentActive: boolean) => {
    try {
      const res = await apiFetch(`/api/agency/staff/${staffId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isActive: !currentActive }),
      });
      if (res.ok) {
        toast.success(t('success'));
        fetchStaff();
      } else {
        const data = await res.json();
        toast.error(apiErrorText(data.error, lang, [t('error'), t('error'), t('error')]));
      }
    } catch {
      toast.error(t('error'));
    }
  };

  const handleCreateStaff = async () => {
    if (!newStaffUsername.trim() || !newStaffFullName.trim() || !newStaffPassword || !user?.agencyId) return;
    // Task 31 bug 8 parity: a staff account must belong to a branch — block
    // submit when none selected (same contract as agency-employees.tsx).
    if (!newStaffBranchId) {
      setNewStaffBranchError(true);
      toast.error(t('staffBranchRequired'));
      return;
    }
    setAddStaffLoading(true);
    try {
      const res = await apiFetch('/api/agency/staff/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agencyId: user.agencyId,
          username: newStaffUsername.trim(),
          fullName: newStaffFullName.trim(),
          password: newStaffPassword,
          staffRole: newStaffRole,
          branchId: newStaffBranchId,
        }),
      });
      if (res.ok) {
        const data = await res.json();
        // Show credentials dialog instead of just toast
        setCreatedCredentials({
          username: data.staff.user.username,
          password: data.initialPassword,
        });
        setCredentialsCopied(false);
        setCredentialsDialogOpen(true);
        toast.success(t('success'));
        resetStaffForm();
        setAddStaffOpen(false);
        fetchStaff();
      } else {
        const data = await res.json();
        if (res.status === 409) {
          toast.error(t('usernameTaken'));
        } else {
          toast.error(apiErrorText(data.error, lang, [t('error'), t('error'), t('error')]));
        }
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setAddStaffLoading(false);
    }
  };

  const handleRemoveStaff = async (staffId: string) => {
    if (!user?.agencyId) return;
    try {
      const res = await apiFetch(`/api/agency/staff/${staffId}`, { method: 'DELETE' });
      if (res.ok) {
        toast.success(t('staffRemoved'));
        fetchStaff();
      } else {
        const data = await res.json();
        toast.error(apiErrorText(data.error, lang, [t('error'), t('error'), t('error')]));
      }
    } catch {
      toast.error(t('error'));
    }
  };

  const fetchSettings = async () => {
    setLoading(true);
    try {
      const params = user?.agencyId ? `?agencyId=${user.agencyId}` : '';
      const res = await apiFetch(`/api/agency/settings${params}`);
      if (res.ok) {
        const data = await res.json();
        setSettings(data);
        originalSettingsRef.current = JSON.parse(JSON.stringify(data));
        setHasUnsavedChanges(false);
      }
      // Task C — the admin-controlled service policy for this agency type
      // decides whether the price field is mandatory in the service dialog.
      apiFetch('/api/agency/services/policy')
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          const p = d?.policy;
          setPriceRequired(!!p?.enforce && p?.servicePriceMode === 'MANDATORY');
        })
        .catch(() => setPriceRequired(false));
    } catch {
      toast.error(t('error'));
    } finally {
      setLoading(false);
    }
  };

  // Detect unsaved changes
  useEffect(() => {
    if (!settings || !originalSettingsRef.current) return;
    const changed = JSON.stringify(settings) !== JSON.stringify(originalSettingsRef.current);
    setHasUnsavedChanges(changed);
  }, [settings]);

  const handleSave = async () => {
    setSaving(true);
    try {
      // Task 37: belt-and-braces plan clamp before the PATCH — never send a
      // capacity value above the plan cap (the server rejects it with 403).
      // Covers the race where the plan cap loaded after the value was typed.
      let payload = settings;
      if (payload) {
        const { value, clamped } = clampCapacity(payload.maxReservations);
        if (clamped) payload = { ...payload, maxReservations: value };
      }
      const res = await apiFetch('/api/agency/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        // Strip the legacy maxQueueSize alias echoed back by GET — the UI
        // edits maxReservations and the server must never see a stale alias.
        body: JSON.stringify(payload ? (() => { const { maxQueueSize: _legacy, ...rest } = payload; return rest; })() : payload,),
      });
      if (res.ok) {
        toast.success(t('success'));
        originalSettingsRef.current = JSON.parse(JSON.stringify(payload));
        setHasUnsavedChanges(false);
      } else {
        const data = await res.json();
        toast.error(apiErrorText(data.error, lang, [t('error'), t('error'), t('error')]));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setSaving(false);
    }
  };

  const toggleSection = (id: string) => {
    setExpandedSections((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const updateSetting = <K extends keyof AgencySettingsData>(key: K, value: AgencySettingsData[K]) => {
    setSettings((prev) => (prev ? { ...prev, [key]: value } : prev));
  };

  const openAddServiceDialog = () => {
    setEditingService(null);
    setSvcName('');
    setSvcNameAr('');
    setSvcNameFr('');
    setSvcPrefix('');
    setSvcPrice('');
    setSvcDuration('');
    setSvcPriority('0');
    setDialogOpen(true);
  };

  const openEditServiceDialog = (svc: AgencyService) => {
    setEditingService(svc);
    setSvcName(svc.name);
    setSvcNameAr(svc.nameAr || '');
    setSvcNameFr(svc.nameFr || '');
    setSvcPrefix(svc.prefix);
    setSvcPrice(svc.price != null ? String(svc.price) : '');
    setSvcDuration(svc.durationMinutes != null ? String(svc.durationMinutes) : '');
    setSvcPriority(String(svc.priority ?? 0));
    setDialogOpen(true);
  };

  const handleSaveService = async () => {
    if (!svcName.trim() || !svcPrefix.trim()) {
      toast.error(t('requiredField'));
      return;
    }
    // Task C — mirror the server-side policy: price mandatory when enforced
    const parsedPrice = svcPrice.trim() === '' ? null : Number(svcPrice);
    if (Number.isNaN(parsedPrice as number) || (parsedPrice as number | null) !== null && (parsedPrice as number) < 0) {
      toast.error(t('requiredField'));
      return;
    }
    if (priceRequired && (parsedPrice === null || parsedPrice <= 0)) {
      toast.error(t('priceMandatory' as TranslationKeys));
      return;
    }
    // P2-10 — duration is optional; when present it must be a positive whole
    // number of minutes. Priority is 0-99 (higher called first).
    const parsedDuration = svcDuration.trim() === '' ? null : Number(svcDuration);
    if (
      (parsedDuration as number | null) !== null &&
      (!Number.isInteger(parsedDuration) || (parsedDuration as number) < 1 || (parsedDuration as number) > 600)
    ) {
      toast.error(t('requiredField'));
      return;
    }
    const parsedPriority = svcPriority.trim() === '' ? 0 : Number(svcPriority);
    if (!Number.isInteger(parsedPriority) || parsedPriority < 0 || parsedPriority > 99) {
      toast.error(t('requiredField'));
      return;
    }

    try {
      const url = editingService
        ? `/api/agency/services/${editingService.id}`
        : '/api/agency/services';
      const method = editingService ? 'PATCH' : 'POST';

      const res = await apiFetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: svcName.trim(),
          nameAr: svcNameAr.trim() || undefined,
          nameFr: svcNameFr.trim() || undefined,
          prefix: svcPrefix.trim().toUpperCase(),
          price: parsedPrice,
          durationMinutes: parsedDuration,
          priority: parsedPriority,
        }),
      });

      if (res.ok) {
        toast.success(t('success'));
        setDialogOpen(false);
        fetchSettings();
      } else {
        const err = await res.json().catch(() => ({}));
        if (err?.error === 'SERVICE_PRICE_REQUIRED') {
          toast.error(t('priceMandatory' as TranslationKeys));
        } else {
          toast.error(t('error'));
        }
      }
    } catch {
      toast.error(t('error'));
    }
  };

  const handleDeleteService = async (id: string) => {
    try {
      const res = await apiFetch(`/api/agency/services/${id}`, { method: 'DELETE' });
      if (res.ok) {
        toast.success(t('success'));
        fetchSettings();
      }
    } catch {
      toast.error(t('error'));
    }
  };

  const handleDeleteAccount = async () => {
    if (!user?.id) return;
    setDeleteLoading(true);
    try {
      const res = await apiFetch('/api/user/delete-account', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: user.id }),
      });
      if (res.ok) {
        toast.success(t('accountDeleted'));
        setDeleteDialogOpen(false);
        logout();
      } else {
        const data = await res.json();
        toast.error(apiErrorText(data.error, lang, [t('deleteAccountError'), t('deleteAccountError'), t('deleteAccountError')]));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setDeleteLoading(false);
      setDeleteConfirmText('');
    }
  };

  // Custom toggle switch component
  const CustomToggle = ({ checked, onCheckedChange, label, description }: { checked: boolean; onCheckedChange: (v: boolean) => void; label: string; description?: string }) => (
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-foreground">{label}</p>
        {description && <p className="text-xs text-muted-foreground mt-0.5">{description}</p>}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onCheckedChange(!checked)}
        className={`relative inline-flex h-7 w-12 flex-shrink-0 rounded-full transition-colors duration-300 focus:outline-none focus:ring-2 focus:ring-emerald-500/30 focus:ring-offset-2 dark:focus:ring-offset-gray-900 cursor-pointer ${
          checked
            ? 'bg-emerald-500 shadow-inner shadow-emerald-600/30'
            : 'bg-gray-300 dark:bg-gray-600 shadow-inner shadow-gray-400/30'
        }`}
      >
        <span
          className={`pointer-events-none absolute top-[3px] h-5 w-5 rounded-full shadow-md bg-white transition-all duration-300 ease-in-out ${
            checked
              ? 'start-[25px]'
              : 'start-[3px]'
          }`}
        />
      </button>
    </div>
  );

  if (loading) {
    return (
      <div className="p-4 lg:p-6 space-y-4 pb-28">
        <Skeleton className="h-8 w-40" />
        <Skeleton className="h-48 rounded-2xl" />
        <Skeleton className="h-64 rounded-2xl" />
      </div>
    );
  }

  return (
    <div className="p-4 lg:p-6 space-y-4 pb-28">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <h1 className="text-2xl font-bold text-foreground">{t('settings')}</h1>
        {/* Immutable account UID — always visible at the top, one-tap copy */}
        {user?.uid ? <AccountUidChip uid={user.uid} compact /> : null}
      </div>

      {/* 0.6.129 — personal ACCOUNT preferences (language / notification
          channel / turn alerts). Agency-operational settings live in the
          sections below; these rows govern the signed-in account itself. */}
      <OwnerAccountPreferences />

      {/* Collapsible Settings Sections */}
      {SECTIONS.map((section, sectionIdx) => {
        const Icon = section.icon;
        const isExpanded = expandedSections[section.id] ?? true;
        const isDanger = section.danger;

        return (
          <motion.div
            key={section.id}
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: sectionIdx * 0.04 }}
          >
            <Card className={`border-0 shadow-sm overflow-hidden bg-white dark:bg-gray-900/80 dark:border-gray-800/50 dark:backdrop-blur-sm dark:shadow-gray-900/50 ${
              isDanger ? 'ring-1 ring-red-200 dark:ring-red-800/50 danger-zone-card' : ''
            }`}>
              {/* Collapsible Header */}
              <button
                onClick={() => toggleSection(section.id)}
                className={`w-full flex items-center justify-between p-4 transition-colors duration-200 text-start ${
                  isDanger
                    ? 'bg-gradient-to-r from-red-50 to-orange-50 dark:from-red-900/10 dark:to-orange-900/10 hover:from-red-100/50 dark:hover:from-red-900/20'
                    : 'hover:bg-gray-50 dark:hover:bg-gray-800/30'
                }`}
              >
                <div className="flex items-center gap-3">
                  <div className={`h-9 w-9 rounded-xl flex items-center justify-center ${
                    isDanger
                      ? 'bg-red-100 dark:bg-red-900/30'
                      : 'bg-emerald-100 dark:bg-emerald-900/30'
                  }`}>
                    <Icon className={`h-4.5 w-4.5 ${
                      isDanger ? 'text-red-600 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400'
                    }`} />
                  </div>
                  <div>
                    <p className={`text-sm font-semibold ${isDanger ? 'text-red-600 dark:text-red-400' : 'text-foreground'}`}>
                      {t(section.titleKey as TranslationKeys)}
                    </p>
                    {isDanger && (
                      <p className="text-[10px] text-red-500/70 dark:text-red-400/60">{t('irreversibleActions') || 'Irreversible actions'}</p>
                    )}
                  </div>
                </div>
                <motion.div
                  animate={{ rotate: isExpanded ? 180 : 0 }}
                  transition={{ duration: 0.25, ease: 'easeInOut' }}
                >
                  <ChevronDown className={`h-5 w-5 ${isDanger ? 'text-red-400' : 'text-muted-foreground'}`} />
                </motion.div>
              </button>

              {/* Collapsible Content */}
              <AnimatePresence initial={false}>
                {isExpanded && (
                  <motion.div
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: 'auto', opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={{ duration: 0.3, ease: 'easeInOut' }}
                    className="overflow-hidden"
                  >
                    <div className="px-4 pb-4">
                      <Separator className="mb-4" />

                      {/* General Info Section */}
                      {section.id === 'general' && (
                        <div className="space-y-4">
                          <p className="text-xs text-muted-foreground -mt-1 mb-2">{t('generalSettingsDesc') || 'Control your queue availability and basic settings'}</p>
                          <CustomToggle
                            checked={settings?.isQueueOpen ?? false}
                            onCheckedChange={(v) => updateSetting('isQueueOpen', v)}
                            label={settings?.isQueueOpen ? t('queueOpen') : t('queueClosedStatus')}
                            description={settings?.isQueueOpen ? t('openNow') : t('closed')}
                          />
                          <Separator />
                          <CustomToggle
                            checked={settings?.kioskModeEnabled ?? false}
                            onCheckedChange={(v) => updateSetting('kioskModeEnabled', v)}
                            label={t('kioskModeEnabled')}
                            description={t('kioskModeDesc')}
                          />
                        </div>
                      )}

                      {/* Task 83-b — Location Section: the agency-level
                          canonical location (map picker + Algeria address
                          fields), loaded from GET /api/agency/profile and
                          saved via PATCH /api/agency/profile. */}
                      {section.id === 'location' && (
                        <div className="space-y-4">
                          <p className="text-xs text-muted-foreground -mt-1 mb-2">{t('locationSettingsDesc')}</p>
                          <MapLocationPicker
                            value={{ latitude: locLatitude, longitude: locLongitude }}
                            onChange={(lat, lng) => {
                              lastLocPinAtRef.current = Date.now(); // r21-5 — explicit pick outranks the centroid follow
                              setLocLatitude(lat);
                              setLocLongitude(lng);
                            }}
                            onLocationSource={(source) => setLocSource(source)}
                            addressFields={{ onDetected: handleGpsDetectedAddress }}
                            height={340}
                          />
                          <div className="space-y-2">
                            <Label className="text-sm flex items-center gap-2">
                              <MapPin className="h-4 w-4 text-muted-foreground" />
                              {t('location.streetAddress')}
                            </Label>
                            <Input
                              value={locAddress}
                              onChange={(e) => setLocAddress(e.target.value)}
                              className="h-11"
                            />
                            {/* r26 — explicit GPS auto-fill (user request) */}
                            <div className="flex justify-end">
                              <GpsAddressButton onFilled={handleSettingsGpsOutcome} />
                            </div>
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div className="space-y-2">
                              <Label className="text-sm">{t('location.wilaya')}</Label>
                              <WilayaSelect
                                value={locWilaya}
                                onValueChange={(code) => {
                                  if (code === locWilaya) return;
                                  lastLocWilayaEditAtRef.current = Date.now(); // r21-5 — user-driven wilaya change
                                  setLocWilaya(code);
                                  // Dependent list — the commune must belong
                                  // to the newly selected wilaya.
                                  setLocCommune('');
                                }}
                                lang={lang}
                                placeholder={t('location.selectWilaya')}
                                aria-label={t('location.wilaya')}
                                triggerClassName="h-11 rounded-xl border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 data-[state=open]:border-emerald-400 focus-visible:border-emerald-400 focus-visible:ring-emerald-500/20"
                              />
                            </div>
                            <div className="space-y-2">
                              <Label className="text-sm">{t('location.commune')}</Label>
                              <CommuneSelect
                                wilayaCode={locWilaya}
                                value={locCommune}
                                onValueChange={setLocCommune}
                                lang={lang}
                                placeholder={t('location.selectCommune')}
                                aria-label={t('location.commune')}
                                triggerClassName="h-11 rounded-xl border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 data-[state=open]:border-emerald-400 focus-visible:border-emerald-400 focus-visible:ring-emerald-500/20"
                              />
                            </div>
                          </div>
                          <div className="space-y-2">
                            <Label className="text-sm">{t('maps.postalCode')}</Label>
                            <Input
                              value={locPostalCode}
                              onChange={(e) => {
                                const value = e.target.value;
                                setLocPostalCode(value);
                                // r21-5 — zip → wilaya cascade (parity with
                                // the create-agency wizard): the first two
                                // digits ARE the wilaya code; a valid 01-58
                                // prefix that differs from the current
                                // selection switches it (and the debounced
                                // centroid effect above follows the map).
                                if (value.trim().length >= 2) {
                                  const digits = value.replace(/\D/g, '');
                                  const prefix = digits.slice(0, 2);
                                  if (LOC_WILAYA_CODE_REGEX.test(prefix) && prefix !== locWilaya) {
                                    lastLocWilayaEditAtRef.current = Date.now(); // zip cascade = user-driven
                                    setLocWilaya(prefix);
                                    // Dependent list — reset the commune.
                                    setLocCommune('');
                                  }
                                }
                              }}
                              className="h-11 w-40"
                              dir="ltr"
                              maxLength={10}
                              placeholder="28019"
                            />
                          </div>
                          <Button
                            className="bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl h-10 gap-2"
                            onClick={handleSaveLocation}
                            disabled={locSaving}
                          >
                            {locSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                            {t('saveLocation')}
                          </Button>
                        </div>
                      )}

                      {/* ─── v0.6.53 — Legal Information section ───
                          Billing/invoice identity (NIF/NIS/RIB/RC/service
                          phone/legal name+address), loaded from the SAME
                          GET /api/agency/profile fetch as the location
                          section and saved via the same PATCH flow.
                          legalRcType is a local label toggle only — the
                          Agency model has no such column; it just relabels
                          the RC input (default 'RC', not persisted). */}
                      {section.id === 'legal' && (
                        <div className="space-y-4">
                          <p className="text-xs text-muted-foreground -mt-1 mb-2">
                            {t('legalInfoSection')} — {t('legalInfoHint')}
                          </p>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div className="space-y-2">
                              <Label className="text-sm">{t('legalName')}</Label>
                              <Input
                                value={legalName}
                                onChange={(e) => setLegalName(e.target.value)}
                                className="h-11 min-h-[44px]"
                                maxLength={120}
                              />
                            </div>
                            <div className="space-y-2">
                              <Label className="text-sm">{t('legalServicePhone')}</Label>
                              <Input
                                value={legalServicePhone}
                                onChange={(e) => setLegalServicePhone(e.target.value)}
                                className="h-11 min-h-[44px]"
                                dir="ltr"
                                maxLength={200}
                                inputMode="tel"
                              />
                            </div>
                          </div>
                          <div className="space-y-2">
                            <Label className="text-sm">{t('legalAddress')}</Label>
                            <Input
                              value={legalAddress}
                              onChange={(e) => setLegalAddress(e.target.value)}
                              className="h-11 min-h-[44px]"
                              maxLength={300}
                            />
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div className="space-y-2">
                              <Label className="text-sm">{t('legalNif')}</Label>
                              <Input
                                value={legalNif}
                                onChange={(e) => setLegalNif(e.target.value)}
                                className="h-11 min-h-[44px]"
                                dir="ltr"
                                maxLength={60}
                              />
                            </div>
                            <div className="space-y-2">
                              <Label className="text-sm">{t('legalNis')}</Label>
                              <Input
                                value={legalNis}
                                onChange={(e) => setLegalNis(e.target.value)}
                                className="h-11 min-h-[44px]"
                                dir="ltr"
                                maxLength={60}
                              />
                            </div>
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div className="space-y-2">
                              <Label className="text-sm">{t('legalRib')}</Label>
                              <Input
                                value={legalRib}
                                onChange={(e) => setLegalRib(e.target.value)}
                                className="h-11 min-h-[44px]"
                                dir="ltr"
                                maxLength={80}
                              />
                            </div>
                            <div className="space-y-2">
                              <Label className="text-sm">{t('legalRcType')}</Label>
                              <Select
                                value={legalRcType}
                                onValueChange={(v) => setLegalRcType(v === 'AUTO_ENTREPRENEUR' ? 'AUTO_ENTREPRENEUR' : 'RC')}
                              >
                                <SelectTrigger className="min-h-[44px]" aria-label={t('legalRcType')}>
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="RC">{t('legalRcTypeRc')}</SelectItem>
                                  <SelectItem value="AUTO_ENTREPRENEUR">{t('legalRcTypeAuto')}</SelectItem>
                                </SelectContent>
                              </Select>
                            </div>
                          </div>
                          <div className="space-y-2">
                            <Label className="text-sm">
                              {legalRcType === 'AUTO_ENTREPRENEUR' ? t('legalRcTypeAuto') : t('legalRcTypeRc')}
                            </Label>
                            <Input
                              value={legalRc}
                              onChange={(e) => setLegalRc(e.target.value)}
                              className="h-11 min-h-[44px]"
                              dir="ltr"
                              maxLength={60}
                            />
                          </div>
                          <Button
                            className="bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl h-10 gap-2"
                            onClick={handleSaveLegalInfo}
                            disabled={legalSaving}
                          >
                            {legalSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                            {t('save')}
                          </Button>
                        </div>
                      )}

                      {/* Working Hours Section */}
                      {section.id === 'hours' && (
                        <div className="space-y-4">
                          <p className="text-xs text-muted-foreground -mt-1 mb-2">{t('workingHoursDesc' as any) || 'Set your business operating hours'}</p>
                          <Label className="text-sm flex items-center gap-2">
                            <Clock className="h-4 w-4 text-muted-foreground" />
                            {t('workingHours')}
                          </Label>
                          <div className="flex items-center gap-3">
                            <Input
                              type="time"
                              value={settings?.workingHoursStart ?? '08:00'}
                              onChange={(e) => updateSetting('workingHoursStart', e.target.value)}
                              className="h-11 w-32"
                              dir="ltr"
                            />
                            <span className="text-sm text-muted-foreground">—</span>
                            <Input
                              type="time"
                              value={settings?.workingHoursEnd ?? '17:00'}
                              onChange={(e) => updateSetting('workingHoursEnd', e.target.value)}
                              className="h-11 w-32"
                              dir="ltr"
                            />
                          </div>
                        </div>
                      )}

                      {/* Services Section */}
                      {section.id === 'services' && (
                        <div className="space-y-3">
                          <p className="text-xs text-muted-foreground -mt-1 mb-2">{t('servicesDesc') || 'Manage the services your agency offers'}</p>
                          <div className="flex items-center justify-between">
                            <Label className="text-sm flex items-center gap-2">
                              <Briefcase className="h-4 w-4 text-muted-foreground" />
                              {t('services')}
                            </Label>
                            <Button
                              size="sm"
                              className="bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg h-8 text-xs"
                              onClick={openAddServiceDialog}
                            >
                              <Plus className="h-3.5 w-3.5 me-1" />
                              {t('addService')}
                            </Button>
                          </div>
                          {(settings?.services ?? []).length === 0 ? (
                            <p className="text-sm text-muted-foreground text-center py-4">{t('noData')}</p>
                          ) : (
                            <div className="space-y-2 max-h-72 overflow-y-auto">
                              {settings?.services.map((svc) => (
                                <div
                                  key={svc.id}
                                  className="flex items-center justify-between p-3 rounded-xl bg-gray-50 dark:bg-gray-900/50 transition-colors hover:bg-gray-100 dark:hover:bg-gray-800/50"
                                >
                                  <div className="flex items-center gap-3">
                                    <div className="h-8 w-8 rounded-lg bg-emerald-100 dark:bg-emerald-900/30 flex items-center justify-center">
                                      <span className="text-xs font-bold text-emerald-700 dark:text-emerald-400">
                                        {svc.prefix}
                                      </span>
                                    </div>
                                    <div>
                                      <p className="text-sm font-medium text-foreground">{svc.name}</p>
                                      {svc.nameAr && (
                                        <p className="text-xs text-muted-foreground">{svc.nameAr}</p>
                                      )}
                                    </div>
                                  </div>
                                  <div className="flex items-center gap-1">
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      className="h-8 w-8 p-0 text-muted-foreground hover:text-foreground"
                                      onClick={() => openEditServiceDialog(svc)}
                                    >
                                      <Edit3 className="h-3.5 w-3.5" />
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      className="h-8 w-8 p-0 text-red-500 hover:text-red-600"
                                      onClick={() => handleDeleteService(svc.id)}
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </Button>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {/* Queue Capacity Section */}
                      {section.id === 'capacity' && (
                        <div className="space-y-5">
                          <p className="text-xs text-muted-foreground -mt-1 mb-2">{t('capacityDesc') || 'Configure queue limits and service timing'}</p>
                          {/* Max Active Reservations */}
                          <div className="space-y-2">
                            <Label className="text-sm flex items-center gap-2">
                              <Users className="h-4 w-4 text-muted-foreground" />
                              {t('maxActiveReservations')}
                            </Label>
                            <p className="text-[11px] text-muted-foreground">{t('maxReservations')}</p>
                            <Input
                              type="number"
                              min={1}
                              max={500}
                              value={settings?.maxReservations ?? 50}
                              onChange={(e) => {
                                // Task 37: clamp against the subscription plan's
                                // capacity cap (-1 = unlimited, null = unknown).
                                const parsed = parseInt(e.target.value);
                                const raw = Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
                                const { value, clamped } = clampCapacity(raw);
                                if (clamped) {
                                  setCapacityWarning(true);
                                  toast.warning(t('capacityExceedsPlan', { n: String(planCapacityCap) }));
                                } else {
                                  setCapacityWarning(false);
                                }
                                updateSetting('maxReservations', value);
                              }}
                              className="h-11 w-40"
                            />
                            {/* Plan limit helper text — Task 37 */}
                            {planCapacityCap !== null && (
                              <p className={`text-[11px] flex items-center gap-1 ${capacityWarning ? 'text-amber-600 dark:text-amber-400 font-medium' : 'text-muted-foreground'}`}>
                                {planCapacityCap === -1 ? (
                                  <>
                                    <CheckCircle2 className="h-3 w-3" />
                                    {t('unlimited')}
                                  </>
                                ) : (
                                  <>
                                    <Info className="h-3 w-3" />
                                    {t('planCapacityLimit', { n: String(planCapacityCap) })}
                                  </>
                                )}
                              </p>
                            )}
                            {capacityWarning && planCapacityCap !== -1 && (
                              <p className="text-[11px] text-amber-600 dark:text-amber-400 flex items-center gap-1">
                                <AlertTriangle className="h-3 w-3" />
                                {t('capacityExceedsPlan', { n: String(planCapacityCap ?? 0) })}
                              </p>
                            )}
                          </div>

                          <Separator />

                          {/* Auto-Pause Toggle */}
                          <CustomToggle
                            checked={settings?.autoPauseWhenFull ?? false}
                            onCheckedChange={(v) => updateSetting('autoPauseWhenFull', v)}
                            label={t('autoPause')}
                            description={t('autoPauseDesc')}
                          />

                          <Separator />

                          {/* Average Service Time */}
                          <div className="space-y-3">
                            <div className="flex items-center justify-between">
                              <Label className="text-sm flex items-center gap-2">
                                <Clock className="h-4 w-4 text-muted-foreground" />
                                {t('avgServiceTime')}
                              </Label>
                              <span className="text-sm font-semibold text-emerald-600">
                                {settings?.avgServiceTime ?? 10} {t('min')}
                              </span>
                            </div>
                            <Slider
                              value={[settings?.avgServiceTime ?? 10]}
                              onValueChange={([v]) => updateSetting('avgServiceTime', v)}
                              min={1}
                              max={60}
                              step={1}
                              className="w-full"
                            />
                          </div>
                        </div>
                      )}

                      {/* Staff Management Section */}
                      {section.id === 'staff' && (
                        <div className="space-y-4">
                          <div className="flex items-center justify-between">
                            <Label className="text-sm flex items-center gap-2">
                              <Users className="h-4 w-4 text-muted-foreground" />
                              {t('staffList')}
                            </Label>
                            <Dialog open={addStaffOpen} onOpenChange={(open) => { setAddStaffOpen(open); if (!open) resetStaffForm(); }}>
                              <DialogTrigger asChild>
                                <Button
                                  size="sm"
                                  className="bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg h-8 text-xs"
                                >
                                  <Plus className="h-3.5 w-3.5 me-1" />
                                  {t('createStaffAccount')}
                                </Button>
                              </DialogTrigger>
                              <DialogContent className="sm:max-w-md">
                                <DialogHeader>
                                  <DialogTitle>{t('createStaffAccount')}</DialogTitle>
                                  <DialogDescription className="sr-only">{t('createStaffAccount')}</DialogDescription>
                                </DialogHeader>
                                <div className="space-y-4 py-2">
                                  <div className="space-y-2">
                                    <Label>{t('staffUsername')}</Label>
                                    <Input
                                      value={newStaffUsername}
                                      onChange={(e) => setNewStaffUsername(e.target.value)}
                                      placeholder={t('enterUsername')}
                                      className="h-11"
                                      dir="ltr"
                                    />
                                  </div>
                                  <div className="space-y-2">
                                    <Label>{t('staffFullName')}</Label>
                                    <Input
                                      value={newStaffFullName}
                                      onChange={(e) => setNewStaffFullName(e.target.value)}
                                      placeholder={t('staffFullName')}
                                      className="h-11"
                                    />
                                  </div>
                                  <div className="space-y-2">
                                    <div className="flex items-center justify-between">
                                      <Label>{t('staffInitialPassword')}</Label>
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="sm"
                                        className="h-7 text-xs text-emerald-600 hover:text-emerald-700 dark:text-emerald-400 dark:hover:text-emerald-300"
                                        onClick={() => {
                                          const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
                                          let pwd = '';
                                          for (let i = 0; i < 8; i++) {
                                            pwd += chars.charAt(Math.floor(Math.random() * chars.length));
                                          }
                                          setNewStaffPassword(pwd);
                                        }}
                                      >
                                        <RefreshCw className="h-3 w-3 me-1" />
                                        {t('generatePassword')}
                                      </Button>
                                    </div>
                                    <Input
                                      type="text"
                                      value={newStaffPassword}
                                      onChange={(e) => setNewStaffPassword(e.target.value)}
                                      placeholder={t('passwordMinLength')}
                                      className="h-11"
                                      dir="ltr"
                                    />
                                  </div>
                                  <div className="space-y-2">
                                    <Label>{t('staffRoleSelect')}</Label>
                                    <Select value={newStaffRole} onValueChange={(v) => setNewStaffRole(v as 'STAFF' | 'MANAGER')}>
                                      <SelectTrigger className="h-11">
                                        <SelectValue />
                                      </SelectTrigger>
                                      <SelectContent>
                                        <SelectItem value="STAFF">{t('staffRoleStaff')}</SelectItem>
                                        <SelectItem value="MANAGER">{t('staffRoleManager')}</SelectItem>
                                      </SelectContent>
                                    </Select>
                                  </div>
                                  {/* Task 37: required branch select — a staff
                                      account must be linked to a branch (same
                                      contract as agency-employees.tsx). */}
                                  <div className="space-y-2">
                                    <Label className={newStaffBranchError ? 'text-red-600 dark:text-red-400' : undefined}>
                                      {t('branch')}
                                      <span className="text-red-500 ms-0.5">*</span>
                                    </Label>
                                    <Select
                                      value={newStaffBranchId || undefined}
                                      onValueChange={(v) => { setNewStaffBranchId(v); setNewStaffBranchError(false); }}
                                    >
                                      <SelectTrigger className={`h-11 ${newStaffBranchError ? 'border-red-400 dark:border-red-500' : ''}`}>
                                        <SelectValue placeholder={t('selectBranch')} />
                                      </SelectTrigger>
                                      <SelectContent>
                                        {branchList.length === 0 ? (
                                          <div className="px-3 py-2 text-xs text-muted-foreground">{t('noBranches')}</div>
                                        ) : (
                                          branchList.map((b) => (
                                            <SelectItem key={b.id} value={b.id}>
                                              {(lang === 'ar' && b.nameAr) || (lang === 'fr' && b.nameFr) || b.name}
                                              {b.isMain ? ` — ${t('mainBranch')}` : ''}
                                            </SelectItem>
                                          ))
                                        )}
                                      </SelectContent>
                                    </Select>
                                    {newStaffBranchError && (
                                      <p className="text-[11px] text-red-500">{t('staffBranchRequired')}</p>
                                    )}
                                  </div>
                                </div>
                                <DialogFooter>
                                  <Button variant="outline" onClick={() => { setAddStaffOpen(false); resetStaffForm(); }}>
                                    {t('cancel')}
                                  </Button>
                                  <Button
                                    className="bg-emerald-600 hover:bg-emerald-700 text-white"
                                    onClick={handleCreateStaff}
                                    disabled={addStaffLoading || !newStaffUsername.trim() || !newStaffFullName.trim() || !newStaffPassword}
                                  >
                                    {addStaffLoading ? <Loader2 className="h-4 w-4 animate-spin me-1" /> : null}
                                    {t('submit')}
                                  </Button>
                                </DialogFooter>
                              </DialogContent>
                            </Dialog>
                          </div>
                          {staffLoading ? (
                            <div className="space-y-2">
                              {[...Array(2)].map((_, i) => (
                                <Skeleton key={i} className="h-14 rounded-xl" />
                              ))}
                            </div>
                          ) : staffList.length === 0 ? (
                            <p className="text-sm text-muted-foreground text-center py-4">{t('noData')}</p>
                          ) : (
                            <div className="space-y-2 max-h-[60dvh] md:max-h-96 overflow-y-auto">
                              {staffList.map((staff) => {
                                const isOwner = staff.role === 'OWNER';
                                const isUserActive = staff.user.isActive;
                                return (
                                  <motion.div
                                    key={staff.id}
                                    initial={{ opacity: 0.95 }}
                                    animate={{ opacity: 1 }}
                                    className={`flex items-center justify-between p-3 rounded-xl transition-colors hover:bg-gray-100 dark:hover:bg-gray-800/50 ${
                                      !isUserActive ? 'bg-gray-50/50 dark:bg-gray-900/30 opacity-70' : 'bg-gray-50 dark:bg-gray-900/50'
                                    }`}
                                  >
                                    <div className="flex items-center gap-3 min-w-0">
                                      <div className={`h-9 w-9 rounded-lg flex items-center justify-center flex-shrink-0 ${
                                        isOwner
                                          ? 'bg-amber-100 dark:bg-amber-900/30'
                                          : staff.role === 'MANAGER'
                                            ? 'bg-purple-100 dark:bg-purple-900/30'
                                            : 'bg-emerald-100 dark:bg-emerald-900/30'
                                      }`}>
                                        <Shield className={`h-4.5 w-4.5 ${
                                          isOwner
                                            ? 'text-amber-700 dark:text-amber-400'
                                            : staff.role === 'MANAGER'
                                              ? 'text-purple-700 dark:text-purple-400'
                                              : 'text-emerald-700 dark:text-emerald-400'
                                        }`} />
                                      </div>
                                      <div className="min-w-0">
                                        <div className="flex items-center gap-2">
                                          <p className="text-sm font-medium text-foreground truncate">{staff.user.fullName}</p>
                                          {isOwner && (
                                            <span className="text-[9px] font-bold bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-400 px-1.5 py-0.5 rounded-full flex-shrink-0">{t('ownerRole')}</span>
                                          )}
                                          {!isOwner && staff.role === 'MANAGER' && (
                                            <span className="text-[9px] font-bold bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-400 px-1.5 py-0.5 rounded-full flex-shrink-0">{t('staffRoleManager')}</span>
                                          )}
                                          {!isOwner && staff.role === 'STAFF' && (
                                            <span className="text-[9px] font-bold bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-400 px-1.5 py-0.5 rounded-full flex-shrink-0">{t('staffRoleStaff')}</span>
                                          )}
                                          {!isUserActive && (
                                            <span className="text-[9px] font-bold bg-gray-200 dark:bg-gray-700/60 text-gray-500 dark:text-gray-400 px-1.5 py-0.5 rounded-full flex-shrink-0">{t('inactive')}</span>
                                          )}
                                        </div>
                                        <p className="text-xs text-muted-foreground">@{staff.user.username}</p>
                                        {staff.user.role === 'AGENCY_STAFF' && !isOwner && (
                                          <p className="text-[10px] text-emerald-600 dark:text-emerald-400 mt-0.5">{t('initialAccountCreated')}</p>
                                        )}
                                      </div>
                                    </div>
                                    <div className="flex items-center gap-1.5 flex-shrink-0">
                                      <span className="text-[10px] text-muted-foreground hidden sm:inline me-1">
                                        {new Date(staff.joinedAt).toLocaleDateString(lang === 'ar' ? 'ar-DZ' : lang === 'fr' ? 'fr-DZ' : 'en-US')}
                                      </span>
                                      {/* Active/Inactive toggle */}
                                      {!isOwner && (
                                        <button
                                          type="button"
                                          role="switch"
                                          aria-checked={isUserActive}
                                          aria-label={isUserActive ? t('active') : t('inactive')}
                                          onClick={() => handleToggleStaffActive(staff.id, isUserActive)}
                                          className={`relative inline-flex h-6 w-11 flex-shrink-0 rounded-full transition-colors duration-300 focus:outline-none focus:ring-2 focus:ring-emerald-500/30 focus:ring-offset-2 dark:focus:ring-offset-gray-900 cursor-pointer ${
                                            isUserActive
                                              ? 'bg-emerald-500 shadow-inner shadow-emerald-600/30'
                                              : 'bg-gray-300 dark:bg-gray-600 shadow-inner shadow-gray-400/30'
                                          }`}
                                        >
                                          <span
                                            className={`pointer-events-none absolute top-[2px] h-5 w-5 rounded-full shadow-md bg-white transition-all duration-300 ease-in-out ${
                                              isUserActive ? 'start-[22px]' : 'start-[2px]'
                                            }`}
                                          />
                                        </button>
                                      )}
                                      {/* Edit button */}
                                      {!isOwner && (
                                        <Button
                                          size="sm"
                                          variant="ghost"
                                          className="h-7 w-7 p-0 text-muted-foreground hover:text-foreground"
                                          onClick={() => openEditStaffDialog(staff)}
                                        >
                                          <Edit3 className="h-3.5 w-3.5" />
                                        </Button>
                                      )}
                                      {/* Delete button */}
                                      {!isOwner && (
                                        <Button
                                          size="sm"
                                          variant="ghost"
                                          className="h-7 w-7 p-0 text-red-500 hover:text-red-600"
                                          onClick={() => handleRemoveStaff(staff.id)}
                                        >
                                          <Trash2 className="h-3.5 w-3.5" />
                                        </Button>
                                      )}
                                    </div>
                                  </motion.div>
                                );
                              })}
                            </div>
                          )}

                          {/* Staff Credentials Success Dialog */}
                          <Dialog open={credentialsDialogOpen} onOpenChange={(open) => { setCredentialsDialogOpen(open); if (!open) setCreatedCredentials(null); }}>
                            <DialogContent className="sm:max-w-md">
                              <DialogHeader>
                                <DialogTitle className="flex items-center gap-2">
                                  <CheckCircle2 className="h-5 w-5 text-emerald-500" />
                                  {t('staffAccountCreated')}
                                </DialogTitle>
                                <DialogDescription>{t('credentialsShareHint')}</DialogDescription>
                              </DialogHeader>
                              {createdCredentials && (
                                <div className="space-y-4 py-2">
                                  <div className="p-4 rounded-xl bg-gradient-to-br from-emerald-50 to-teal-50 dark:from-emerald-900/20 dark:to-teal-900/20 border border-emerald-200 dark:border-emerald-800/30">
                                    <div className="space-y-3">
                                      <div className="flex items-center justify-between">
                                        <div>
                                          <p className="text-xs text-muted-foreground">{t('username')}</p>
                                          <p className="text-sm font-semibold text-foreground" dir="ltr">{createdCredentials.username}</p>
                                        </div>
                                      </div>
                                      <div className="h-px bg-emerald-200 dark:bg-emerald-800/30" />
                                      <div className="flex items-center justify-between">
                                        <div>
                                          <p className="text-xs text-muted-foreground">{t('password')}</p>
                                          <p className="text-sm font-semibold text-foreground" dir="ltr">{createdCredentials.password}</p>
                                        </div>
                                      </div>
                                    </div>
                                  </div>
                                  <div className="flex gap-2">
                                    <Button
                                      className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white"
                                      onClick={async () => {
                                        const text = `${t('username')}: ${createdCredentials.username}\n${t('password')}: ${createdCredentials.password}`;
                                        try {
                                          await navigator.clipboard.writeText(text);
                                          setCredentialsCopied(true);
                                          toast.success(t('credentialsCopied'));
                                          setTimeout(() => setCredentialsCopied(false), 2000);
                                        } catch {
                                          toast.error(t('error'));
                                        }
                                      }}
                                    >
                                      {credentialsCopied ? (
                                        <>
                                          <CheckCircle2 className="h-4 w-4 me-1" />
                                          {t('copied')}
                                        </>
                                      ) : (
                                        <>
                                          <Copy className="h-4 w-4 me-1" />
                                          {t('copyCredentials')}
                                        </>
                                      )}
                                    </Button>
                                  </div>
                                  <p className="text-xs text-amber-600 dark:text-amber-400 text-center">
                                    {t('credentialsWarning')}
                                  </p>
                                </div>
                              )}
                            </DialogContent>
                          </Dialog>

                          {/* Edit Staff Dialog */}
                          <Dialog open={editStaffOpen} onOpenChange={(open) => { setEditStaffOpen(open); if (!open) setEditingStaffId(null); }}>
                            <DialogContent className="sm:max-w-md">
                              <DialogHeader>
                                <DialogTitle>{t('editStaffMember')}</DialogTitle>
                                <DialogDescription className="sr-only">{t('editStaffMember')}</DialogDescription>
                              </DialogHeader>
                              <div className="space-y-4 py-2">
                                <div className="space-y-2">
                                  <Label>{t('staffFullName')}</Label>
                                  <Input
                                    value={editFullName}
                                    onChange={(e) => setEditFullName(e.target.value)}
                                    placeholder={t('staffFullName')}
                                    className="h-11"
                                  />
                                </div>
                                <div className="space-y-2">
                                  <Label>{t('staffRoleSelect')}</Label>
                                  <Select value={editRole} onValueChange={(v) => setEditRole(v as 'STAFF' | 'MANAGER')}>
                                    <SelectTrigger className="h-11">
                                      <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                      <SelectItem value="STAFF">{t('staffRoleStaff')}</SelectItem>
                                      <SelectItem value="MANAGER">{t('staffRoleManager')}</SelectItem>
                                    </SelectContent>
                                  </Select>
                                </div>
                                <div className="flex items-center justify-between gap-3">
                                  <div className="min-w-0 flex-1">
                                    <p className="text-sm font-medium text-foreground">{t('status')}</p>
                                    <p className="text-xs text-muted-foreground mt-0.5">{editIsActive ? t('active') : t('inactive')}</p>
                                  </div>
                                  <button
                                    type="button"
                                    role="switch"
                                    aria-checked={editIsActive}
                                    onClick={() => setEditIsActive(!editIsActive)}
                                    className={`relative inline-flex h-7 w-12 flex-shrink-0 rounded-full transition-colors duration-300 focus:outline-none focus:ring-2 focus:ring-emerald-500/30 focus:ring-offset-2 dark:focus:ring-offset-gray-900 cursor-pointer ${
                                      editIsActive
                                        ? 'bg-emerald-500 shadow-inner shadow-emerald-600/30'
                                        : 'bg-gray-300 dark:bg-gray-600 shadow-inner shadow-gray-400/30'
                                    }`}
                                  >
                                    <span
                                      className={`pointer-events-none absolute top-[3px] h-5 w-5 rounded-full shadow-md bg-white transition-all duration-300 ease-in-out ${
                                        editIsActive ? 'start-[25px]' : 'start-[3px]'
                                      }`}
                                    />
                                  </button>
                                </div>
                                {/* Permissions Editor */}
                                {editPermissions && (
                                  <div className="mt-2">
                                    <Separator className="mb-3" />
                                    <p className="text-sm font-semibold text-foreground mb-2 flex items-center gap-2">
                                      <Shield className="h-4 w-4 text-emerald-600" />
                                      {t('permissions') || 'Permissions'}
                                    </p>
                                    <div className="max-h-64 overflow-y-auto">
                                      <StaffPermissionsEditor
                                        permissions={editPermissions}
                                        onChange={setEditPermissions}
                                        staffRole={editRole}
                                      />
                                    </div>
                                  </div>
                                )}
                              </div>
                              <DialogFooter>
                                <Button variant="outline" onClick={() => { setEditStaffOpen(false); setEditingStaffId(null); }}>
                                  {t('cancel')}
                                </Button>
                                <Button
                                  className="bg-emerald-600 hover:bg-emerald-700 text-white"
                                  onClick={handleUpdateStaff}
                                  disabled={editStaffLoading || !editFullName.trim()}
                                >
                                  {editStaffLoading ? <Loader2 className="h-4 w-4 animate-spin me-1" /> : null}
                                  {t('save')}
                                </Button>
                              </DialogFooter>
                            </DialogContent>
                          </Dialog>
                        </div>
                      )}

                      {/* Branches Section — Task 37: real read-only summary
                          (the full CRUD lives in the dedicated Branches view) */}
                      {section.id === 'branches' && (
                        <div className="space-y-4">
                          <p className="text-xs text-muted-foreground -mt-1 mb-2">{t('branchManagementDesc') || 'Manage branches and service counters for your agency'}</p>
                          {branchesLoading ? (
                            <div className="space-y-2">
                              {[...Array(2)].map((_, i) => (
                                <Skeleton key={i} className="h-16 rounded-xl" />
                              ))}
                            </div>
                          ) : branchList.length === 0 ? (
                            <div className="flex flex-col items-center justify-center py-6 text-center">
                              <div className="h-16 w-16 rounded-2xl bg-emerald-100 dark:bg-emerald-900/30 flex items-center justify-center mb-4">
                                <Building2 className="h-8 w-8 text-emerald-600 dark:text-emerald-400" />
                              </div>
                              <p className="text-sm font-medium text-foreground mb-1">{t('noBranches')}</p>
                              <p className="text-xs text-muted-foreground max-w-sm mb-4">{t('noBranchesDesc')}</p>
                            </div>
                          ) : (
                            <div className="space-y-2 max-h-[60dvh] md:max-h-96 overflow-y-auto">
                              {branchList.map((branch) => {
                                const branchLabel = (lang === 'ar' && branch.nameAr) || (lang === 'fr' && branch.nameFr) || branch.name;
                                const counterCount = branch._count?.counters ?? 0;
                                return (
                                  <div
                                    key={branch.id}
                                    className={`p-3 rounded-xl transition-colors hover:bg-gray-100 dark:hover:bg-gray-800/50 ${
                                      branch.isActive ? 'bg-gray-50 dark:bg-gray-900/50' : 'bg-gray-50/50 dark:bg-gray-900/30 opacity-70'
                                    }`}
                                  >
                                    <div className="flex items-start justify-between gap-2">
                                      <div className="flex items-start gap-3 min-w-0">
                                        <div className={`h-9 w-9 rounded-lg flex items-center justify-center flex-shrink-0 ${
                                          branch.isMain
                                            ? 'bg-amber-100 dark:bg-amber-900/30'
                                            : 'bg-emerald-100 dark:bg-emerald-900/30'
                                        }`}>
                                          <Building2 className={`h-4.5 w-4.5 ${
                                            branch.isMain
                                              ? 'text-amber-700 dark:text-amber-400'
                                              : 'text-emerald-700 dark:text-emerald-400'
                                          }`} />
                                        </div>
                                        <div className="min-w-0">
                                          <div className="flex items-center gap-2 flex-wrap">
                                            <p className="text-sm font-medium text-foreground truncate">{branchLabel}</p>
                                            {branch.isMain && (
                                              <span className="text-[9px] font-bold bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-400 px-1.5 py-0.5 rounded-full flex-shrink-0">{t('mainBranch')}</span>
                                            )}
                                            {!branch.isActive && (
                                              <span className="text-[9px] font-bold bg-gray-200 dark:bg-gray-700/60 text-gray-500 dark:text-gray-400 px-1.5 py-0.5 rounded-full flex-shrink-0">{t('inactive')}</span>
                                            )}
                                          </div>
                                          {branch.address && (
                                            <p className="text-xs text-muted-foreground truncate mt-0.5">{branch.address}</p>
                                          )}
                                          <div className="flex items-center gap-3 mt-1">
                                            {branch.phone && (
                                              <span className="text-[10px] text-muted-foreground" dir="ltr">{branch.phone}</span>
                                            )}
                                            <span className="text-[10px] text-muted-foreground">
                                              {t('counters')}: {counterCount}
                                            </span>
                                          </div>
                                        </div>
                                      </div>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                          <div className="flex flex-col items-center justify-center pt-2 text-center">
                            <p className="text-xs text-muted-foreground max-w-sm mb-3">{t('branchesFullManageDesc')}</p>
                            <Button
                              className="bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl gap-2"
                              onClick={() => {
                                const { setView } = useAppStore.getState();
                                setView('agency-branches');
                              }}
                            >
                              <Building2 className="h-4 w-4" />
                              {t('goToBranches')}
                              <ArrowRight className="h-4 w-4 rtl:rotate-180" />
                            </Button>
                          </div>
                        </div>
                      )}

                      {/* SMS Configuration Section */}
                      {section.id === 'sms' && (
                        <div className="space-y-4">
                          <p className="text-xs text-muted-foreground -mt-1 mb-2">{t('smsBalanceConfigDesc') || 'Configure SMS settings and balance for your agency'}</p>

                          {/* Sponsor SMS Toggle */}
                          <CustomToggle
                            checked={settings?.sponsorSms ?? false}
                            onCheckedChange={(v) => updateSetting('sponsorSms', v)}
                            label={t('sponsorSms') || 'Sponsor SMS'}
                            description={t('sponsorSmsDesc') || 'Enable SMS sponsorship for customers'}
                          />

                          <Separator />

                          {/* SMS Balance */}
                          <div className="space-y-2">
                            <Label className="text-sm font-medium flex items-center gap-2">
                              <MessageSquare className="h-4 w-4 text-teal-600 dark:text-teal-400" />
                              {t('smsBalanceConfig') || 'SMS Balance'}
                            </Label>
                            <p className="text-[11px] text-muted-foreground">{t('smsBalanceLedgerDesc') || 'Managed by approved purchases — read-only'}</p>
                            <div className="flex items-center gap-3">
                              {/* P0-1: read-only — the wallet is ledger-managed
                                  (APPROVED purchases + guarded decrements);
                                  editing it from settings was removed. */}
                              <Input
                                type="number"
                                min={0}
                                value={settings?.smsBalance ?? 0}
                                disabled
                                className="h-11 w-32 opacity-80"
                                dir="ltr"
                              />
                              <span className="text-xs text-muted-foreground">{t('messages')}</span>
                            </div>
                          </div>

                          {/* SMS Balance visual display */}
                          <div className="p-3 rounded-xl bg-gradient-to-br from-emerald-50 to-teal-50 dark:from-emerald-900/20 dark:to-teal-900/20">
                            <div className="flex items-center justify-between">
                              <div className="flex items-center gap-2.5">
                                <div className="h-9 w-9 rounded-lg bg-emerald-100 dark:bg-emerald-800/40 flex items-center justify-center flex-shrink-0">
                                  <MessageSquare className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                                </div>
                                <div>
                                  <p className="text-sm font-semibold text-foreground">{t('smsBalanceConfig') || 'SMS Balance'}</p>
                                  <p className="text-[11px] text-muted-foreground">{t('availableMessages') || 'Available Messages'}</p>
                                </div>
                              </div>
                              <span className="text-2xl font-bold text-emerald-600 dark:text-emerald-400">
                                {settings?.smsBalance ?? 0}
                              </span>
                            </div>
                          </div>
                        </div>
                      )}

                      {/* Security — biometric login (Task 80) + full data resync (Task 2-c-2) */}
                      {section.id === 'security' && (
                        <div className="space-y-3">
                          <p className="text-xs text-muted-foreground -mt-1 mb-2">{t('biometricLogin')}</p>
                          <BiometricSettingsCard />
                          <Separator />
                          {/* Account-level action — shared component, same for every role/shell */}
                          <FullResyncButton />
                          <Separator />
                          {/* App-update delivery — auto-download + Wi-Fi-only + manual check */}
                          <p className="text-xs text-muted-foreground">{t('updateSettingsSection')}</p>
                          <AppUpdateSettingsCard />
                          <Separator />
                          {/* logs-1 — manual log push to the VPS vault (fallback for a stalled realtime stream) */}
                          <p className="text-xs text-muted-foreground">{t('uploadLogsNow')}</p>
                          <ManualLogUpload />
                        </div>
                      )}

                      {/* Danger Zone */}
                      {section.id === 'danger' && (
                        <div className="space-y-3">
                          <p className="text-sm text-muted-foreground">{t('deleteAccountDesc')}</p>
                          <AlertDialog open={deleteDialogOpen} onOpenChange={(open) => { setDeleteDialogOpen(open); if (!open) setDeleteConfirmText(''); }}>
                            <AlertDialogTrigger asChild>
                              <Button
                                variant="outline"
                                className="border-red-200 text-red-600 hover:bg-red-50 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-900/20 rounded-xl h-10"
                              >
                                <Trash2 className="h-4 w-4 me-2" />
                                {t('deleteAccount')}
                              </Button>
                            </AlertDialogTrigger>
                            <AlertDialogContent className="sm:max-w-md">
                              <AlertDialogHeader>
                                <AlertDialogTitle className="flex items-center gap-2 text-red-600">
                                  <AlertTriangle className="h-5 w-5" />
                                  {t('deleteAccount')}
                                </AlertDialogTitle>
                                <AlertDialogDescription className="space-y-3">
                                  <p>{t('deleteAccountDesc')}</p>
                                  <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-xl p-3">
                                    <p className="text-xs text-red-600 dark:text-red-400 font-medium">
                                      ⚠️ {t('deleteAccountWarning')}
                                    </p>
                                  </div>
                                  <div className="space-y-2">
                                    <p className="text-sm text-muted-foreground">{t('typeDeleteToConfirm')}</p>
                                    <Input
                                      value={deleteConfirmText}
                                      onChange={(e) => setDeleteConfirmText(e.target.value)}
                                      placeholder={lang === 'ar' ? 'حذف' : lang === 'fr' ? 'supprimer' : 'delete'}
                                      className="h-10"
                                      dir="ltr"
                                    />
                                  </div>
                                </AlertDialogDescription>
                              </AlertDialogHeader>
                              <AlertDialogFooter className="flex-col gap-2 sm:flex-col">
                                <AlertDialogCancel className="w-full rounded-xl h-10">
                                  {t('cancel')}
                                </AlertDialogCancel>
                                <Button
                                  onClick={handleDeleteAccount}
                                  disabled={deleteLoading || deleteConfirmText !== (lang === 'ar' ? 'حذف' : lang === 'fr' ? 'supprimer' : 'delete')}
                                  className="w-full bg-red-600 hover:bg-red-700 text-white rounded-xl h-10"
                                >
                                  {deleteLoading ? <Loader2 className="h-4 w-4 animate-spin me-2" /> : <Trash2 className="h-4 w-4 me-2" />}
                                  {t('deleteAccount')}
                                </Button>
                              </AlertDialogFooter>
                            </AlertDialogContent>
                          </AlertDialog>
                        </div>
                      )}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </Card>
          </motion.div>
        );
      })}

      {/* Add/Edit Service Dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {editingService ? t('edit') : t('addService')}
            </DialogTitle>
            <DialogDescription className="sr-only">
              {editingService ? t('edit') : t('addService')}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label>{t('serviceName')} {t('inEnglish')}</Label>
              <Input
                value={svcName}
                onChange={(e) => setSvcName(e.target.value)}
                placeholder={t('serviceNamePlaceholder')}
                className="h-11"
              />
            </div>
            <div className="space-y-2">
              <Label>{t('serviceName')} {lang === 'ar' ? '(العربية)' : lang === 'fr' ? '(Arabe)' : '(Arabic)'}</Label>
              <Input
                value={svcNameAr}
                onChange={(e) => setSvcNameAr(e.target.value)}
                placeholder={lang === 'ar' ? 'استشارة عامة' : lang === 'fr' ? 'Consultation générale' : 'General consultation'}
                className="h-11"
                dir="rtl"
              />
            </div>
            <div className="space-y-2">
              <Label>{t('serviceName')} (Français)</Label>
              <Input
                value={svcNameFr}
                onChange={(e) => setSvcNameFr(e.target.value)}
                placeholder="Consultation générale"
                className="h-11"
              />
            </div>
            <div className="space-y-2">
              <Label>
                {t('servicePrefix')}
              </Label>
              <Input
                value={svcPrefix}
                onChange={(e) => setSvcPrefix(e.target.value.toUpperCase())}
                placeholder="A"
                className="h-11 w-24"
                maxLength={3}
              />
            </div>
            {/* Task C — service price (DZD). Marked required when the admin
                policy for this agency type is MANDATORY + enforce. */}
            <div className="space-y-2">
              <Label>
                {t('servicePrice' as TranslationKeys)}
                {priceRequired && <span className="text-red-500 ms-1">*</span>}
              </Label>
              <div className="relative">
                <Input
                  value={svcPrice}
                  onChange={(e) => setSvcPrice(e.target.value.replace(/[^0-9.]/g, ''))}
                  placeholder={priceRequired ? t('priceMandatory' as TranslationKeys) : t('priceOptional' as TranslationKeys)}
                  className="h-11 pe-14"
                  inputMode="decimal"
                />
                <span className="absolute end-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground font-medium">
                  DZD
                </span>
              </div>
              {priceRequired && (
                <p className="text-xs text-amber-600 dark:text-amber-400">
                  {t('servicePriceRequiredHint' as TranslationKeys)}
                </p>
              )}
            </div>
            {/* P2-10 — owner-set service duration: the authoritative ETA
                estimate for this service (overrides measured history). */}
            <div className="space-y-2">
              <Label>{t('serviceDuration' as TranslationKeys)}</Label>
              <div className="relative">
                <Input
                  value={svcDuration}
                  onChange={(e) => setSvcDuration(e.target.value.replace(/[^0-9]/g, ''))}
                  placeholder={t('serviceDurationPlaceholder' as TranslationKeys)}
                  className="h-11 pe-14"
                  inputMode="numeric"
                />
                <span className="absolute end-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground font-medium">
                  {t('minutes' as TranslationKeys)}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                {t('serviceDurationHint' as TranslationKeys)}
              </p>
            </div>
            {/* P2-10 — queue priority: higher-priority services are called
                first; 0 = normal FIFO order. */}
            <div className="space-y-2">
              <Label>{t('servicePriority' as TranslationKeys)}</Label>
              <Input
                value={svcPriority}
                onChange={(e) => setSvcPriority(e.target.value.replace(/[^0-9]/g, ''))}
                placeholder="0"
                className="h-11 w-24"
                inputMode="numeric"
              />
              <p className="text-xs text-muted-foreground">
                {t('servicePriorityHint' as TranslationKeys)}
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialogOpen(false)}>
              {t('cancel')}
            </Button>
            <Button
              className="bg-emerald-600 hover:bg-emerald-700 text-white"
              onClick={handleSaveService}
            >
              {t('save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Floating Save Button */}
      <AnimatePresence>
        {hasUnsavedChanges && (
          <motion.div
            initial={{ y: 80, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 80, opacity: 0 }}
            transition={{ type: 'spring', stiffness: 300, damping: 25 }}
            className="fixed bottom-[calc(5rem+env(safe-area-inset-bottom,0px))] lg:bottom-20 inset-x-4 z-40 lg:inset-x-auto lg:start-auto lg:end-6"
          >
            <div className="flex items-center justify-center gap-2">
              {/* Unsaved changes toast */}
              <motion.div
                initial={{ opacity: 0, scale: 0.9 }}
                animate={{ opacity: 1, scale: 1 }}
                className="bg-gray-900 dark:bg-gray-100 text-white dark:text-gray-900 text-xs font-medium px-3 py-2 rounded-lg shadow-xl flex items-center gap-2"
              >
                <motion.div
                  animate={{ scale: [1, 1.3, 1] }}
                  transition={{ duration: 1.5, repeat: Infinity , ease: 'easeInOut' }}
                  className="h-2 w-2 rounded-full bg-amber-400"
                />
                {t('unsavedChanges') || 'You have unsaved changes'}
              </motion.div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Floating Save Button - always visible at bottom */}
      <motion.div
        initial={{ y: 40, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        transition={{ delay: 0.3 }}
        // 0.6.51 mobile audit — bottom-6 landed the Save button squarely on
        // the shell's fixed MobileBottomActionBar (both z-50, Save painted on
        // top → taps meant for Menu/Logout hit Save). Ride above the bar on
        // mobile; desktop keeps the original float.
        className="fixed bottom-[calc(3.5rem+env(safe-area-inset-bottom,0px))] lg:bottom-6 inset-x-4 z-50 lg:inset-x-auto lg:start-auto lg:end-6"
      >
        <div className="max-w-lg mx-auto lg:max-w-none">
          <Button
            onClick={handleSave}
            disabled={saving || !hasUnsavedChanges}
            className={`w-full h-13 font-semibold text-base rounded-2xl shadow-xl transition-all duration-300 flex items-center justify-center gap-2 ${
              hasUnsavedChanges
                ? 'bg-gradient-to-r from-emerald-600 via-teal-600 to-emerald-600 hover:from-emerald-700 hover:via-teal-700 hover:to-emerald-700 text-white shadow-emerald-500/30 hover:shadow-emerald-500/40 hover:scale-[1.01]'
                : 'bg-gray-200 dark:bg-gray-800 text-muted-foreground'
            }`}
          >
            {saving ? (
              <Loader2 className="h-5 w-5 animate-spin" />
            ) : (
              <Save className="h-5 w-5" />
            )}
            {t('save')}
            {hasUnsavedChanges && (
              <motion.span
                initial={{ scale: 0 }}
                animate={{ scale: 1 }}
                className="h-3 w-3 rounded-full bg-amber-400 inline-block"
              />
            )}
          </Button>
        </div>
      </motion.div>
    </div>
  );
}
