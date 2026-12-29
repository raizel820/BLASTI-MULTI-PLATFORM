'use client';

import { useLanguage } from '@/hooks/use-language';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import {
  DropdownMenu, DropdownMenuTrigger, DropdownMenuContent,
  DropdownMenuSeparator, DropdownMenuItem,
} from '@/components/ui/dropdown-menu';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select';
import { motion } from 'framer-motion';
import {
  RefreshCw, QrCode, Cast, Cable, ExternalLink,
  Loader2, Printer, Settings, Square, CheckCheck, Wifi,
  RadioTower, Usb, X, MonitorPlay, Trash2, Unplug,
  Plug, Send, Cloud, Star,
} from 'lucide-react';
import {
  type AgencyDevice, type RealDiscoveredDevice, type CommandType,
  DEVICE_TYPE_CONFIG, STATUS_CONFIG, SCREEN_LAYOUT_CONFIG, DISCOVERY_SOURCE_CONFIG,
  getLocalizedString, getLocalizedName, getLocalizedLabel,
  StatusDot, timeSince,
} from './types';

/** printerConfig arrives as a JSON string (local API) or object (cloud M7). */
export function parseDevicePrinterConfig(device: AgencyDevice | null): Record<string, unknown> {
  if (!device?.printerConfig) return {};
  if (typeof device.printerConfig === 'object') return device.printerConfig as Record<string, unknown>;
  try { return JSON.parse(device.printerConfig) as Record<string, unknown>; } catch { return {}; }
}

/** The printer AgencyDevice id assigned to a kiosk via its printerConfig. */
export function kioskAssignedPrinterId(device: AgencyDevice | null): string {
  const cfg = parseDevicePrinterConfig(device);
  return typeof cfg.defaultPrinterDeviceId === 'string' ? cfg.defaultPrinterDeviceId : '';
}

// ─── Connected device card ──────────────────────────────────────────────────

export function ManagerDeviceCard({
  device, lang, busy, printers, isDefaultTv, onSetDefaultTv, onSetDefaultPrinter,
  onQuickRefresh, onPreview, onCast, onCredentials, onEdit, onPair, onUnpair, onCommand,
  onToggleEnable, onDelete,
}: {
  device: AgencyDevice;
  lang: string;
  busy: boolean;
  /** 0.6.104 — agency's registered printers (per-kiosk default selector). */
  printers: AgencyDevice[];
  /** 0.6.131 — this TV is the agency's default casting display. */
  isDefaultTv: boolean;
  /** 0.6.131 — toggle the default-TV flag (set when off / clear when on). */
  onSetDefaultTv: () => void;
  /** 0.6.104 — persist the kiosk default-printer assignment ('' = agency default). */
  onSetDefaultPrinter: (printerId: string) => void;
  onQuickRefresh: () => void;
  onPreview: () => void;
  /** 0.6.96 — direct board cast to a registered TV (CAST_URL command). */
  onCast?: () => void;
  onCredentials: () => void;
  onEdit: () => void;
  onPair: () => void;
  onUnpair: () => void;
  onCommand: (ct: CommandType) => void;
  onToggleEnable: () => void;
  onDelete: () => void;
}) {
  const { t } = useLanguage();
  const typeCfg = DEVICE_TYPE_CONFIG[device.type] ?? DEVICE_TYPE_CONFIG.APP;
  const statusCfg = STATUS_CONFIG[device.status] ?? STATUS_CONFIG.OFFLINE;
  const Icon = typeCfg.icon;
  const isTvLike = device.type === 'TV' || device.type === 'DISPLAY';
  const isKiosk = device.type === 'KIOSK';
  const layoutCfg = SCREEN_LAYOUT_CONFIG[device.screenLayout];
  // 0.6.104 — kiosk default-printer assignment: current printer row (null
  // when unassigned → the kiosk uses the agency-level DefaultPrinter).
  const assignedPrinterId = isKiosk ? kioskAssignedPrinterId(device) : '';
  const assignedPrinter = assignedPrinterId ? printers.find((p) => p.id === assignedPrinterId) ?? null : null;
  const printerTag = `${t('dmKioskPrinterTag')}: ${
    assignedPrinter ? getLocalizedName(assignedPrinter, lang) : t('dmKioskPrinterAgencyDefault')
  }`;

  return (
    <motion.div layout initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25 }}>
      <Card className={`h-full transition-shadow hover:shadow-md ${device.status === 'DISABLED' ? 'opacity-60' : ''}`}>
        <CardContent className="flex h-full flex-col gap-3 p-4">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className={`p-2 rounded-lg shrink-0 ${typeCfg.color}`}>
                <Icon className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold">{getLocalizedName(device, lang)}</p>
                <p className="text-[11px] text-muted-foreground truncate">
                  {getLocalizedLabel(typeCfg, lang)}
                  {device.branch ? ` · ${device.branch.name}` : ''}
                </p>
              </div>
            </div>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0" aria-label="device actions">
                  <Settings className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                <DropdownMenuItem onClick={onEdit}>
                  <Settings className="h-4 w-4 me-2" />
                  {getLocalizedString('تعديل', 'Modifier', 'Edit', lang)}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={onPair}>
                  <QrCode className="h-4 w-4 me-2" />
                  {getLocalizedString('رمز الربط', 'Code de jumelage', 'Pairing code', lang)}
                </DropdownMenuItem>
                {/* 0.6.131 — default casting display (TV cards only): the star
                    moves the flag; the starred TV is what "Cast to default TV"
                    targets. */}
                {isTvLike && (
                  <DropdownMenuItem
                    onClick={onSetDefaultTv}
                    disabled={busy}
                    className={isDefaultTv ? 'text-amber-600 dark:text-amber-400' : ''}
                  >
                    <Star className={`h-4 w-4 me-2 ${isDefaultTv ? 'fill-amber-400 text-amber-500' : ''}`} />
                    {isDefaultTv
                      ? getLocalizedString('إلغاء الشاشة الافتراضية', 'Retirer écran par défaut', 'Remove default screen', lang)
                      : getLocalizedString('تعيين كشاشة افتراضية', 'Définir écran par défaut', 'Set as default screen', lang)}
                  </DropdownMenuItem>
                )}
                {device.status !== 'DISABLED' ? (
                  <DropdownMenuItem onClick={onToggleEnable}>
                    <X className="h-4 w-4 me-2" />
                    {getLocalizedString('تعطيل', 'Désactiver', 'Disable', lang)}
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem onClick={onToggleEnable}>
                    <CheckCheck className="h-4 w-4 me-2" />
                    {getLocalizedString('تفعيل', 'Activer', 'Enable', lang)}
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => onCommand('REFRESH')}>
                  <RefreshCw className="h-4 w-4 me-2" />
                  {getLocalizedString('تحديث', 'Rafraîchir', 'Refresh', lang)}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => onCommand('CLEAR_CACHE')}>
                  <RefreshCw className="h-4 w-4 me-2" />
                  {getLocalizedString('مسح الذاكرة', 'Vider le cache', 'Clear cache', lang)}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => onCommand('REBOOT')} className="text-red-600 dark:text-red-400">
                  <Square className="h-4 w-4 me-2" />
                  {getLocalizedString('إعادة تشغيل', 'Redémarrer', 'Reboot', lang)}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                {device.pairingCode && (
                  <DropdownMenuItem onClick={onUnpair} className="text-orange-600 dark:text-orange-400">
                    <Unplug className="h-4 w-4 me-2" />
                    {getLocalizedString('فك الربط', 'Dissocier', 'Unpair', lang)}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onClick={onDelete} className="text-red-600 dark:text-red-400">
                  <Trash2 className="h-4 w-4 me-2" />
                  {getLocalizedString('حذف', 'Supprimer', 'Delete', lang)}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          {/* Status + meta row */}
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <Badge variant="secondary" className={`gap-1 ${statusCfg.color}`}>
              <StatusDot status={device.status} />
              {getLocalizedLabel(statusCfg, lang)}
            </Badge>
            {/* 0.6.126 — PROTOCOL BADGE (user requirement): whether this
                registered device connects over the LAN/WiFi (device-to-device
                against the branch desktop) or via the Cloud API server. */}
            {(() => {
              const ct = String(device.connectionType || '').toUpperCase();
              const isLan = ct === 'LAN' || ct === 'WIFI';
              return (
                <span
                  className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 ${
                    isLan
                      ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400'
                      : 'bg-amber-100 text-amber-700 dark:bg-amber-950/40 dark:text-amber-400'
                  }`}
                  title={isLan
                    ? getLocalizedString('جهاز إلى جهاز عبر الشبكة المحلية', 'Appareil à appareil via le réseau local', 'Device-to-device over the LAN/WiFi', lang)
                    : getLocalizedString('عبر خادم السحابة', 'Via le serveur cloud', 'Via the Cloud API server', lang)}
                >
                  {isLan ? <Wifi className="h-3 w-3" /> : <Cloud className="h-3 w-3" />}
                  {isLan
                    ? getLocalizedString('شبكة محلية', 'LAN/WiFi', 'LAN/WiFi', lang)
                    : getLocalizedString('سحابة', 'Cloud', 'Cloud', lang)}
                </span>
              );
            })()}
            {device.ipAddress && (
              <span className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 font-mono" dir="ltr">
                {device.connectionType === 'WIFI' ? <Wifi className="h-3 w-3" /> : <Cable className="h-3 w-3" />}
                {device.ipAddress}
              </span>
            )}
            {isTvLike && layoutCfg?.isTvDesign && (
              <span className="inline-flex items-center gap-1 rounded-md bg-emerald-100 px-1.5 py-0.5 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400">
                <MonitorPlay className="h-3 w-3" />
                {getLocalizedLabel(layoutCfg, lang)}
              </span>
            )}
            {/* 0.6.131 — default casting display badge on TV cards */}
            {isTvLike && isDefaultTv && (
              <span
                className="inline-flex items-center gap-1 rounded-md bg-amber-100 px-1.5 py-0.5 text-amber-700 dark:bg-amber-950/40 dark:text-amber-400"
                title={getLocalizedString('الشاشة الافتراضية لبث اللوحة', 'Écran de diffusion par défaut', 'Default casting screen', lang)}
              >
                <Star className="h-3 w-3 fill-amber-400 text-amber-500" />
                {getLocalizedString('افتراضية', 'par défaut', 'default', lang)}
              </span>
            )}
            {/* 0.6.104 — current default-printer assignment on kiosk cards */}
            {isKiosk && (
              <span className="inline-flex items-center gap-1 rounded-md bg-sky-100 px-1.5 py-0.5 text-sky-700 dark:bg-sky-950/40 dark:text-sky-400 max-w-full">
                <Printer className="h-3 w-3 shrink-0" />
                <span className="truncate">{printerTag}</span>
              </span>
            )}
          </div>

          {/* 0.6.104 — per-kiosk default printer (Fault: the kiosk must print
              on the printer registered/attached to its branch). Compact
              select over the agency's registered printers; "Agency default"
              clears the assignment so the agency-level DefaultPrinter wins. */}
          {isKiosk && (
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-muted-foreground shrink-0">{t('dmKioskPrinterDefault')}</span>
              {printers.length === 0 ? (
                <span className="text-[11px] text-amber-600 dark:text-amber-400 truncate">{t('dmKioskPrinterNoRegistered')}</span>
              ) : (
                <Select
                  value={assignedPrinterId || 'agency-default'}
                  onValueChange={(v) => onSetDefaultPrinter(v === 'agency-default' ? '' : v)}
                  disabled={busy}
                >
                  <SelectTrigger className="h-7 flex-1 min-w-0 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="agency-default">{t('dmKioskPrinterAgencyDefault')}</SelectItem>
                    {printers.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {getLocalizedName(p, lang)} · {p.connectionType}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </div>
          )}

          <p className="text-[11px] text-muted-foreground mt-auto">
            {device.lastHeartbeatAt
              ? getLocalizedString('آخر ظهور', 'Dernière activité', 'Last seen', lang) + `: ${timeSince(device.lastHeartbeatAt)}`
              : getLocalizedString('لم يتصل بعد', 'Jamais connecté', 'Never connected', lang)}
          </p>

          {/* Quick actions */}
          <div className="flex flex-wrap items-center gap-1.5">
            <Button variant="outline" size="sm" className="h-8 flex-1 min-w-[78px] gap-1 text-xs" disabled={busy || device.status === 'OFFLINE' || device.status === 'DISABLED'} onClick={onQuickRefresh}>
              {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
              {getLocalizedString('تحديث', 'Rafraîchir', 'Refresh', lang)}
            </Button>
            {isTvLike && (
              <>
                <Button variant="outline" size="sm" className="h-7 flex-1 gap-1 text-xs" onClick={onPreview}>
                  <ExternalLink className="h-3 w-3" />
                  {getLocalizedString('معاينة', 'Aperçu', 'Preview', lang)}
                </Button>
                {/* 0.6.131 — one-click default-screen flag right on the card */}
                <Button
                  variant="outline"
                  size="sm"
                  className={`h-7 gap-1 text-xs ${
                    isDefaultTv
                      ? 'border-amber-300/60 bg-amber-50 text-amber-700 hover:bg-amber-100 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-400 dark:hover:bg-amber-950/50'
                      : 'text-muted-foreground hover:text-amber-600 dark:hover:text-amber-400'
                  }`}
                  disabled={busy}
                  onClick={onSetDefaultTv}
                  title={isDefaultTv
                    ? getLocalizedString('إلغاء الشاشة الافتراضية', 'Retirer écran par défaut', 'Remove default screen', lang)
                    : getLocalizedString('تعيين كشاشة افتراضية', 'Définir écran par défaut', 'Set as default screen', lang)}
                >
                  {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Star className={`h-3 w-3 ${isDefaultTv ? 'fill-amber-400 text-amber-500' : ''}`} />}
                  {isDefaultTv
                    ? getLocalizedString('افتراضية ✓', 'Défaut ✓', 'Default ✓', lang)
                    : getLocalizedString('افتراضية', 'Défaut', 'Default', lang)}
                </Button>
                {/* 0.6.96 — direct cast: the TV's BLASTI board app navigates to
                    the board (CAST_URL command) — no browser, no Chromecast tab. */}
                {onCast && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 flex-1 gap-1 text-xs border-cyan-300/60 text-cyan-700 hover:bg-cyan-50 dark:border-cyan-900/50 dark:text-cyan-400 dark:hover:bg-cyan-950/30"
                    disabled={busy}
                    onClick={onCast}
                  >
                    {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Cast className="h-3 w-3" />}
                    {getLocalizedString('بث', 'Diffuser', 'Cast', lang)}
                  </Button>
                )}
              </>
            )}
            {isKiosk && (
              <Button variant="outline" size="sm" className="h-7 flex-1 gap-1 text-xs" onClick={onCredentials}>
                <QrCode className="h-3 w-3" />
                {getLocalizedString('بيانات الدخول', 'Identifiants', 'Credentials', lang)}
              </Button>
            )}
            {!device.pairingCode && (
              <Button variant="outline" size="sm" className="h-7 flex-1 gap-1 text-xs" onClick={onPair}>
                <QrCode className="h-3 w-3" />
                {getLocalizedString('ربط', 'Associer', 'Pair', lang)}
              </Button>
            )}
          </div>
        </CardContent>
      </Card>
    </motion.div>
  );
}

// ─── Discovered (unregistered) device card ──────────────────────────────────

/** Icon per discovered type (DEVICE_TYPE_CONFIG icons are injected lazily). */
function DiscoveredTypeIcon({ device }: { device: RealDiscoveredDevice }) {
  const cfg = device.type !== 'UNKNOWN' ? DEVICE_TYPE_CONFIG[device.type as keyof typeof DEVICE_TYPE_CONFIG] : null;
  if (cfg && cfg.icon) {
    const Icon = cfg.icon;
    return <Icon className="h-4 w-4" />;
  }
  if (device.connectionType === 'USB') return <Usb className="h-4 w-4" />;
  return <RadioTower className="h-4 w-4" />;
}

export function DiscoveredCard({
  device, lang, busy, tvSaved, isDefaultPrinter, isDefaultTv, onSetDefaultTv,
  connecting, connectVerified, printingTest, pairRequested, pairDelivery,
  registeredPeripheral, savedAsDevice,
  onSaveTv, onCast, onPair, onSavePrinter, onSavePrinterAsDevice, onRegisterPeripheral, onTestPrinter, onPrintTest, onConnect, onDismiss,
}: {
  device: RealDiscoveredDevice;
  lang: string;
  busy: boolean;
  tvSaved: boolean;
  isDefaultPrinter: boolean;
  /** 0.6.131 — this discovered TV is the agency's default casting display. */
  isDefaultTv?: boolean;
  /** 0.6.131 — flag this discovered TV as the default casting display. */
  onSetDefaultTv?: () => void;
  connecting: boolean;
  connectVerified: 'verified' | 'failed' | undefined;
  printingTest: boolean;
  /** 0.6.96 — pairing request already sent from this card. */
  pairRequested?: boolean;
  /** 0.6.126 — the protocol the pairing request actually used (card badge). */
  pairDelivery?: string;
  /** 0.6.100 — this USB peripheral printer is already registered. */
  registeredPeripheral?: boolean;
  /** 0.6.105 — this printer already exists as a registered PRINTER device. */
  savedAsDevice?: boolean;
  onSaveTv: () => void;
  onCast: () => void;
  /** 0.6.96 — request pairing from a discovered BLASTI card. */
  onPair: () => void;
  onSavePrinter: () => void;
  /** 0.6.105 — save the printer as a real connected PRINTER device row. */
  onSavePrinterAsDevice: () => void;
  /** 0.6.100 — register a host-attached USB printer as a shared branch printer. */
  onRegisterPeripheral: () => void;
  onTestPrinter: () => void;
  onPrintTest: () => void;
  onConnect: () => void;
  onDismiss: () => void;
}) {
  const isTv = device.type === 'TV';
  const isPrinter = device.type === 'PRINTER';
  const isPeripheralPrinter = isPrinter && device.source === 'peripheral-report';
  // 0.6.101 — a printer card at 127.0.0.1 is attached to THIS PC (the scan's
  // Phase-5 local enumeration). Show it like a peripheral, not a loopback IP.
  const isLocalPrinter = isPrinter && device.ip === '127.0.0.1';
  const isConnectable = !!device.ip && (device.port ?? 0) > 0 && device.connectionType !== 'USB'
    // 0.6.92 — ROUTER removed: the gateway is never a connectable peer.
    // PORT > 0 required: a BLASTI phone announcing itself via the UDP pairing
    // beacon has NO http server to probe (port 0) — it pairs through the
    // pairing-request flow, not the connect probe.
    && ['PC', 'APP', 'KIOSK', 'PHONE', 'IOT', 'UNKNOWN'].includes(device.type);
  const sourceCfg = DISCOVERY_SOURCE_CONFIG[device.source];
  const SourceIcon = sourceCfg?.icon ?? RadioTower;
  const typeCfg = device.type !== 'UNKNOWN' ? DEVICE_TYPE_CONFIG[device.type as keyof typeof DEVICE_TYPE_CONFIG] : null;
  const confidence = typeof device.confidence === 'number' ? device.confidence : undefined;
  const isBlasti = device.category === 'BLASTI';
  // 0.6.126 — PROTOCOL BADGE (user requirement: "in discovery result and
  // devices card add used protocol and whether its cloud or LAN/WIFI request
  // and connection"). A scan card was reached over the LOCAL NETWORK — the
  // transport protocol rides the source; the badge always names LAN/WiFi.
  const protocol = 'LAN/WiFi';
  const protocolDetail = (() => {
    const src = String(device.source || '').toLowerCase();
    if (src === 'udp-beacon' || src === 'live-beacon') return 'UDP beacon';
    if (src.startsWith('mdns')) return 'mDNS';
    if (src === 'ssdp' || src === 'upnp') return 'SSDP/UPnP';
    if (src === 'ws-discovery') return 'WS-Discovery';
    if (src === 'tcp-sweep' || src === 'tcp') return 'TCP probe';
    if (src === 'ping' || src === 'arp') return 'ICMP/ARP';
    if (src === 'peripheral-report') return 'USB (via host)';
    return undefined;
  })();

  return (
    // 0.6.126 — flex-wrap + min-w-0 + break-words: a multi-word device name
    // ("Canon G2010 series", "Xiaomi Redmi Note 13 Pro") squeezed the action
    // buttons to a sliver and collapsed the card. The middle block now keeps
    // a floor width and the name wraps instead of truncating to nothing.
    <div className={`flex flex-wrap items-center gap-x-2.5 gap-y-2 rounded-xl border bg-background px-3 py-2.5 ${isBlasti ? 'border-emerald-300/60 dark:border-emerald-900/50' : ''}`}>
      <div className={`p-2 rounded-lg shrink-0 ${typeCfg?.color ?? sourceCfg?.color ?? 'bg-muted'}`}>
        <DiscoveredTypeIcon device={device} />
      </div>
      <div className="flex-1 basis-48">
        <div className="flex items-start gap-1.5 min-w-0">
          <p className="break-words text-sm font-medium leading-snug" title={device.name}>{device.name}</p>
          {device.cached && device.status !== 'ONLINE' && (
            <span className="shrink-0 rounded-full bg-muted px-1.5 py-px text-[9px] text-muted-foreground">
              {getLocalizedString('سابق', 'cache', 'cached', lang)}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1 flex-wrap text-[11px] text-muted-foreground">
          <span className="truncate" dir="ltr">
            {isLocalPrinter
              ? getLocalizedString('موصولة بهذا الحاسوب', 'Attaché à ce PC', 'Attached to this PC', lang)
              : device.ip
                ? `${device.ip}${device.port ? `:${device.port}` : ''}`
                : (device.cupsName || 'USB')}
          </span>
          {/* 0.6.86 — ALWAYS surface a type chip (even UNKNOWN) so every scan
              result answers "is this a computer / phone / printer?". The
              classifier now types bare hosts via TTL + hostname heuristics. */}
          <span className={`rounded-full px-1.5 py-px text-[9px] ${typeCfg?.color ?? 'bg-muted text-muted-foreground'}`}>
            {typeCfg
              ? getLocalizedLabel(typeCfg, lang)
              : getLocalizedString('جهاز', 'Appareil', 'Device', lang)}
          </span>
          {/* 0.6.86 — manufacturer/model line (HP · LaserJet M404 …) */}
          {(device.manufacturer || device.model) && (
            <span className="truncate max-w-[180px]" dir="ltr">
              {device.manufacturer}{device.manufacturer && device.model ? ' · ' : ''}{device.model}
            </span>
          )}
          {/* 0.6.102 — STRICT result-filter chips (audit requirement). The
              manager's discovery results are exactly: PC WITH BLASTI DESKTOP
              APP · PHONE WITH BLASTI APP · PHONE/TABLET WITH BLASTI APP IN
              KIOSK MODE · printers/TVs. The announcing surface decides the
              chip; a generic type chip alone could not separate a kiosk-mode
              tablet from a staff phone (both arrive as 'blasti-phone'). */}
          {isBlasti && device.blastiMode === 'kiosk' && (
            <span className="rounded-full bg-teal-100 text-teal-700 dark:bg-teal-950/40 dark:text-teal-400 px-1.5 py-px text-[9px]">
              {getLocalizedString('هاتف/لوحي — وضع الكيوسك', 'Téléphone/Tablette — Mode kiosque', 'Phone/Tablet — BLASTI Kiosk Mode', lang)}
            </span>
          )}
          {isBlasti && device.blastiMode === 'desktop' && (
            <span className="rounded-full bg-violet-100 text-violet-700 dark:bg-violet-950/40 dark:text-violet-400 px-1.5 py-px text-[9px]">
              {getLocalizedString('حاسوب — تطبيق بلاستي', 'PC — App BLASTI', 'PC — BLASTI Desktop App', lang)}
            </span>
          )}
          {isBlasti && device.blastiMode === 'phone' && (
            <span className="rounded-full bg-rose-100 text-rose-700 dark:bg-rose-950/40 dark:text-rose-400 px-1.5 py-px text-[9px]">
              {getLocalizedString('هاتف — تطبيق بلاستي', 'Téléphone — App BLASTI', 'Phone — BLASTI App', lang)}
            </span>
          )}
          {/* 0.6.96 — self-announced platform chip (the app SHARED this info) */}
          {device.platform && (
            <span className="rounded-full bg-muted px-1.5 py-px text-[9px] uppercase" dir="ltr">
              {device.platform}
            </span>
          )}
          {/* 0.6.126 — PROTOCOL + TRANSPORT chip: how this card was reached and
              over which network family (LAN/WiFi vs Cloud). */}
          <span className="rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400 px-1.5 py-px text-[9px] font-medium">
            {getLocalizedString('شبكة محلية', 'Réseau local', protocol, lang)}{protocolDetail ? ` · ${protocolDetail}` : ''}
          </span>
          {pairRequested && pairDelivery && (
            <span className="rounded-full bg-sky-100 text-sky-700 dark:bg-sky-950/40 dark:text-sky-400 px-1.5 py-px text-[9px]" dir="ltr" title={pairDelivery}>
              {getLocalizedString('عبر', 'via', 'via', lang)} {pairDelivery}
            </span>
          )}
          {/* 0.6.100 — CASCADE PERIPHERAL chip: this printer hangs off another PC */}
          {isPeripheralPrinter && (
            <span className="rounded-full bg-sky-100 text-sky-700 dark:bg-sky-950/40 dark:text-sky-400 px-1.5 py-px text-[9px]" dir="ltr">
              USB · {getLocalizedString('عبر', 'via', 'via', lang)} {device.hostName || device.hostIp || device.ip}
            </span>
          )}
          {typeof confidence === 'number' && (
            <span className={`rounded-full px-1.5 py-px text-[9px] ${
              confidence >= 85
                ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400'
                : confidence >= 60
                  ? 'bg-amber-100 text-amber-700 dark:bg-amber-950/40 dark:text-amber-400'
                  : 'bg-muted text-muted-foreground'
            }`}>
              {confidence}%
            </span>
          )}
          {' · '}
          <SourceIcon className="inline h-3 w-3" /> {sourceCfg?.labelEn ?? device.source}
          {isDefaultPrinter ? ` · ${getLocalizedString('افتراضية', 'défaut', 'default', lang)}` : ''}
          {isTv && isDefaultTv ? ` · ${getLocalizedString('الشاشة الافتراضية', 'écran par défaut', 'default screen', lang)}` : ''}
        </div>
      </div>
      <div className="flex items-center gap-1 shrink-0 flex-wrap justify-end">
        {busy && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
        {/* 0.6.96 — PAIRING REQUEST BUTTON on discovery results: every active
            BLASTI app card (desktop / kiosk / phone beacon) gets a one-click
            pairing request — no more "visible but unpairable" beacon cards.
            0.6.103 — PRINTERS are excluded: a printer does not run the BLASTI
            app and can never accept a pairing request; linking a printer means
            saving it as the branch default or registering it as a shared
            peripheral, NOT pairing. The old Pair button on printer cards sent
            requests no printer could answer ("الطابعة لا يمكن ربطها"). */}
        {isBlasti && device.type !== 'TV' && device.type !== 'PRINTER' && (
          <Button
            variant="outline"
            size="sm"
            className={`h-7 gap-1 text-xs ${pairRequested ? 'border-emerald-300 text-emerald-700 dark:text-emerald-400' : 'border-emerald-300/60 text-emerald-700 hover:bg-emerald-50 dark:border-emerald-900/50 dark:text-emerald-400 dark:hover:bg-emerald-950/30'}`}
            disabled={busy || pairRequested}
            onClick={onPair}
          >
            {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Send className="h-3 w-3" />}
            {pairRequested
              ? getLocalizedString('أُرسل الطلب', 'Envoyé', 'Sent', lang)
              : getLocalizedString('طلب ربط', 'Associer', 'Pair', lang)}
          </Button>
        )}
        {isTv && (
          <>
            {!tvSaved && (
              <Button variant="outline" size="sm" className="h-7 text-xs" onClick={onSaveTv}>
                {getLocalizedString('حفظ', 'Enregistrer', 'Save', lang)}
              </Button>
            )}
            {/* 0.6.131 — DEFAULT-TV flag on discovered TV cards: available as
                soon as the TV is saved/registered (the flag lives on the
                registered row); a starred card shows "default ✓" instead. */}
            {isDefaultTv ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-1 text-[10px] font-medium text-amber-700 dark:bg-amber-950/40 dark:text-amber-400">
                <Star className="h-3 w-3 fill-amber-400 text-amber-500" />
                {getLocalizedString('افتراضية ✓', 'par défaut ✓', 'default ✓', lang)}
              </span>
            ) : (
              tvSaved && onSetDefaultTv && (
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1 text-xs text-amber-600 hover:bg-amber-50 dark:text-amber-400 dark:hover:bg-amber-950/30"
                  disabled={busy}
                  onClick={onSetDefaultTv}
                  title={getLocalizedString('تعيين كشاشة افتراضية للبث', 'Définir comme écran de diffusion par défaut', 'Set as default casting screen', lang)}
                >
                  <Star className="h-3 w-3" />
                  {getLocalizedString('افتراضية', 'Défaut', 'Default', lang)}
                </Button>
              )
            )}
            <Button variant="outline" size="sm" className="h-7 gap-1 text-xs" onClick={onCast}>
              <Cast className="h-3 w-3" />
              {getLocalizedString('بث', 'Diffuser', 'Cast', lang)}
            </Button>
          </>
        )}
        {isPrinter && (
          <>
            {/* 0.6.100 — REGISTER a host-attached USB printer (shared printing) */}
            {isPeripheralPrinter && !registeredPeripheral && (
              <Button
                variant="outline"
                size="sm"
                className="h-7 gap-1 text-xs border-sky-300/60 text-sky-700 hover:bg-sky-50 dark:border-sky-900/50 dark:text-sky-400 dark:hover:bg-sky-950/30"
                onClick={onRegisterPeripheral}
              >
                <Usb className="h-3 w-3" />
                {getLocalizedString('تسجيل', 'Enregistrer', 'Register', lang)}
              </Button>
            )}
            {registeredPeripheral && (
              <span className="rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400 px-1.5 py-px text-[9px]">
                {getLocalizedString('مسجّلة ✓', 'Enregistrée ✓', 'Registered ✓', lang)}
              </span>
            )}
            {/* 0.6.105 — SAVE AS CONNECTED DEVICE: every printer card (local
                USB, network or peripheral-report) can now be saved as a real
                PRINTER device row. This is what feeds the agency's registered
                printer list — and therefore the per-kiosk "Default printer"
                selector on the kiosk cards below. */}
            {!isPeripheralPrinter && !savedAsDevice && (
              <Button
                variant="outline"
                size="sm"
                className="h-7 gap-1 text-xs border-amber-300/60 text-amber-700 hover:bg-amber-50 dark:border-amber-900/50 dark:text-amber-400 dark:hover:bg-amber-950/30"
                disabled={busy}
                onClick={onSavePrinterAsDevice}
              >
                <Printer className="h-3 w-3" />
                {getLocalizedString('حفظ كجهاز', 'Enregistrer l\'appareil', 'Save as device', lang)}
              </Button>
            )}
            {savedAsDevice && !isPeripheralPrinter && (
              <span className="rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400 px-1.5 py-px text-[9px]">
                {getLocalizedString('محفوظة كجهاز ✓', 'Appareil ✓', 'Saved as device ✓', lang)}
              </span>
            )}
            {!isPeripheralPrinter && !isDefaultPrinter && (
              <Button variant="outline" size="sm" className="h-7 text-xs" onClick={onSavePrinter}>
                {getLocalizedString('تعيين', 'Définir', 'Set', lang)}
              </Button>
            )}
            {!isPeripheralPrinter && (
              <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={onTestPrinter}>
                {getLocalizedString('اختبار', 'Tester', 'Test', lang)}
              </Button>
            )}
            {!isPeripheralPrinter && (device.ip || device.cupsName) && (
              <Button variant="outline" size="sm" className="h-7 gap-1 text-xs" onClick={onPrintTest} disabled={printingTest} title={isLocalPrinter ? 'OS print service' : 'ESC/POS'}>
                {printingTest ? <Loader2 className="h-3 w-3 animate-spin" /> : <Send className="h-3 w-3" />}
                {getLocalizedString('صفحة اختبار', 'page test', 'test page', lang)}
              </Button>
            )}
          </>
        )}
        {isConnectable && (
          <Button
            variant="outline"
            size="sm"
            className={`h-7 gap-1 text-xs ${connectVerified === 'verified' ? 'border-emerald-300 text-emerald-700 dark:text-emerald-400' : connectVerified === 'failed' ? 'border-red-200 text-red-600' : ''}`}
            onClick={onConnect}
            disabled={connecting}
          >
            {connecting ? <Loader2 className="h-3 w-3 animate-spin" /> : <Plug className="h-3 w-3" />}
            {connectVerified === 'verified'
              ? getLocalizedString('متصل', 'Connecté', 'Connected', lang)
              : connectVerified === 'failed'
                ? getLocalizedString('غير متاح', 'Injoignable', 'Unreachable', lang)
                : getLocalizedString('اتصال', 'Connecter', 'Connect', lang)}
          </Button>
        )}
        <Button variant="ghost" size="icon" className="h-7 w-7" onClick={onDismiss} aria-label="dismiss">
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
  );
}
