'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { apiFetch } from '@/lib/api-fetch';
import {
  type ScanState,
  type RealDiscoveredDevice,
  type ProtocolStatus,
  DEFAULT_SCAN_STATE,
  deviceApi,
} from '@/components/agency/devices/types';

// Routing note: all discovery endpoints go through `apiFetch` (shared client).
// Paths are built with deviceApi() — apiClient injects the gateway hint
// (XTransformPort=3003) ONLY on gateway origins; inside Electron every call
// targets the local API on :3080 where the real discovery routes live.
const POLL_INTERVAL = 2000;
const SLOW_POLL_INTERVAL = 30000;
// Stop the 3s scan polling after this many consecutive failures — otherwise a
// dead/misconfigured API gets polled FOREVER while the UI shows a fake scan.
// (Regression guard: this stop existed in 95b4d90 and was wiped by the a2ce27b revert.)
const MAX_SCAN_POLL_FAILURES = 3;

interface DiscoveryServiceReturn {
  scanState: ScanState;
  discoveredDevices: RealDiscoveredDevice[];
  serviceAvailable: boolean;
  protocols: ProtocolStatus[];
  startScan: () => Promise<void>;
  stopScan: () => Promise<void>;
}

export function useDiscoveryService(agencyId: string | undefined): DiscoveryServiceReturn {
  const [scanState, setScanState] = useState<ScanState>(DEFAULT_SCAN_STATE);
  const [discoveredDevices, setDiscoveredDevices] = useState<RealDiscoveredDevice[]>([]);
  const [serviceAvailable, setServiceAvailable] = useState(false);
  const [protocols, setProtocols] = useState<ProtocolStatus[]>([]);

  const pollTimerRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const mountedRef = useRef(true);
  const scanPollFailuresRef = useRef(0);
  // 0.7.16 (audit F-11): the previous scanning flag lives in a ref — the old
  // code captured it INSIDE the setScanState updater (impure updater).
  const wasScanningRef = useRef(false);

  /** Shared failure-stop: after N consecutive poll failures, end the scan locally. */
  const noteScanPollFailure = useCallback(() => {
    scanPollFailuresRef.current += 1;
    if (scanPollFailuresRef.current >= MAX_SCAN_POLL_FAILURES && mountedRef.current) {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = undefined;
      }
      setScanState((prev) => ({ ...prev, scanning: false, phase: 'idle' }));
      scanPollFailuresRef.current = 0;
    }
  }, []);

  // Health check — proxy through API
  const checkHealth = useCallback(async () => {
    try {
      const res = await apiFetch(deviceApi('/discovery/health'));
      if (res.ok) {
        const data = await res.json();
        if (data.status === 'ok' && mountedRef.current) {
          setServiceAvailable(true);
          return;
        }
      }
      if (mountedRef.current) setServiceAvailable(false);
    } catch {
      if (mountedRef.current) setServiceAvailable(false);
    }
  }, []);

  // Poll discovered devices — proxy through API
  const pollDevices = useCallback(async () => {
    try {
      const res = await apiFetch(deviceApi('/discovery/devices'));
      if (!res.ok) return;
      const data = await res.json();
      if (data.devices && Array.isArray(data.devices) && mountedRef.current) {
        const devices: RealDiscoveredDevice[] = data.devices.map((d: Record<string, unknown>) => ({
          id: String(d.id ?? ''),
          source: (d.source as RealDiscoveredDevice['source']) ?? 'database',
          category: (d.category as RealDiscoveredDevice['category']) ?? 'NETWORK',
          type: (d.type as RealDiscoveredDevice['type']) ?? 'UNKNOWN',
          name: String(d.name ?? d.ip ?? 'Unknown'),
          nameAr: d.nameAr ? String(d.nameAr) : undefined,
          nameFr: d.nameFr ? String(d.nameFr) : undefined,
          ip: String(d.ip ?? ''),
          port: Number(d.port ?? 0),
          mac: d.mac ? String(d.mac) : undefined,
          model: d.model ? String(d.model) : undefined,
          manufacturer: d.manufacturer ? String(d.manufacturer) : undefined,
          appVersion: d.appVersion ? String(d.appVersion) : undefined,
          fingerprint: d.fingerprint ? String(d.fingerprint) : undefined,
          capabilities: Array.isArray(d.capabilities) ? d.capabilities.map(String) : [],
          status: d.status === 'ONLINE' ? 'ONLINE' as const : 'STALE' as const,
          lastSeen: typeof d.lastSeen === 'number' ? d.lastSeen : Date.now(),
          firstSeen: typeof d.firstSeen === 'number' ? d.firstSeen : Date.now(),
          connectionType: (['LAN', 'WIFI', 'USB', 'UNKNOWN'].includes(d.connectionType as string)
            ? d.connectionType as RealDiscoveredDevice['connectionType']
            : 'UNKNOWN') as RealDiscoveredDevice['connectionType'],
          ssdpLocation: d.ssdpLocation ? String(d.ssdpLocation) : undefined,
          httpUrl: d.httpUrl ? String(d.httpUrl) : undefined,
          httpTitle: d.httpTitle ? String(d.httpTitle) : undefined,
          httpServer: d.httpServer ? String(d.httpServer) : undefined,
          httpStatus: typeof d.httpStatus === 'number' ? d.httpStatus : undefined,
          ssdpServer: d.ssdpServer ? String(d.ssdpServer) : undefined,
          ssdpSt: d.ssdpSt ? String(d.ssdpSt) : undefined,
          mdnsService: d.mdnsService ? String(d.mdnsService) : undefined,
          // 0.6.99 — TCP-sweep evidence (jetdirect/googlecast/airplay/roku …)
          // feeds the signal-backed whitelist predicate on the client.
          tcpServices: Array.isArray(d.tcpServices) ? d.tcpServices.map(String) : undefined,
          usbVendorId: d.usbVendorId ? String(d.usbVendorId) : undefined,
          usbProductId: d.usbProductId ? String(d.usbProductId) : undefined,
          cupsUri: d.cupsUri ? String(d.cupsUri) : undefined,
          cupsName: d.cupsName ? String(d.cupsName) : undefined,
          cupsState: d.cupsState ? String(d.cupsState) : undefined,
          usbBusDevice: d.usbBusDevice ? String(d.usbBusDevice) : undefined,
          macVendor: d.macVendor ? String(d.macVendor) : undefined,
          reverseDnsName: d.reverseDnsName ? String(d.reverseDnsName) : undefined,
          netbiosName: d.netbiosName ? String(d.netbiosName) : undefined,
          // 0.6.78 — identification quality + BLASTI identity + cache flag
          confidence: typeof d.confidence === 'number' ? d.confidence : undefined,
          identitySource: d.identitySource ? String(d.identitySource) : undefined,
          cached: Boolean(d.cached),
          verifiedAt: typeof d.verifiedAt === 'number' ? d.verifiedAt : undefined,
          blastiMode: d.blastiMode ? String(d.blastiMode) : undefined,
          blastiInfo: (d.blastiInfo && typeof d.blastiInfo === 'object')
            ? d.blastiInfo as RealDiscoveredDevice['blastiInfo']
            : undefined,
          // 0.6.96 — app-shared device info (self-announced beacons) + live flag
          deviceTypeShared: d.deviceTypeShared ? String(d.deviceTypeShared) : undefined,
          platform: d.platform ? String(d.platform) : undefined,
          pairable: Boolean(d.pairable),
          // 0.6.101 — CASCADE PERIPHERALS: the BLASTI host a USB printer is
          // attached to (the card chip "USB · via <host>" needs these).
          hostIp: d.hostIp ? String(d.hostIp) : undefined,
          hostName: d.hostName ? String(d.hostName) : undefined,
          hostFingerprint: d.hostFingerprint ? String(d.hostFingerprint) : undefined,
          hostPort: typeof d.hostPort === 'number' ? d.hostPort : undefined,
        }));
        setDiscoveredDevices(devices);
      }
    } catch {
      // Silent — discovery service may not be running
    }
  }, []);

  // Poll scan status — proxy through API
  const pollScanStatus = useCallback(async () => {
    try {
      const res = await apiFetch(deviceApi('/discovery/scan/status'));
      if (!res.ok) {
        noteScanPollFailure();
        return;
      }
      scanPollFailuresRef.current = 0;
      const data = await res.json();
      if (mountedRef.current) {
        // 0.7.16 (audit F-11): capture the previous scanning flag in a REF —
        // reading it inside the setScanState updater is a side effect inside
        // an impure updater (double-invoked under StrictMode → false "scan
        // completed" transitions and an early interval teardown).
        const wasScanning = !!wasScanningRef.current;
        wasScanningRef.current = data.scanning ?? false;
        setScanState((prev) => ({
          ...prev,
          scanning: data.scanning ?? false,
          scanId: data.scanId ?? prev.scanId,
          totalIPs: data.totalIPs ?? prev.totalIPs,
          scannedIPs: data.scannedIPs ?? prev.scannedIPs,
          currentSubnet: data.currentSubnet ?? prev.currentSubnet,
          phase: data.phase ?? (data.scanning ? prev.phase : 'idle'),
          devicesFound: data.devicesFound ?? prev.devicesFound,
          subnets: Array.isArray(data.subnets) ? data.subnets : prev.subnets,
          protocolsUsed: Array.isArray(data.protocolsUsed) ? data.protocolsUsed : prev.protocolsUsed,
          elapsed: typeof data.elapsed === 'number' ? data.elapsed : prev.elapsed,
        }));

        // If scan completed, stop status polling
        if (!data.scanning && wasScanning) {
          if (pollTimerRef.current) {
            clearInterval(pollTimerRef.current);
            pollTimerRef.current = undefined;
          }
          // Final device poll
          await pollDevices();
        }
      }
    } catch {
      noteScanPollFailure();
    }
  }, [pollDevices, noteScanPollFailure]);

  // Poll protocols (less frequent — every 30s) — proxy through API
  const pollProtocols = useCallback(async () => {
    try {
      const res = await apiFetch(deviceApi('/discovery/protocols'));
      if (!res.ok) return;
      const data = await res.json();
      if (data.protocols && Array.isArray(data.protocols) && mountedRef.current) {
        // Backend contract: { name, status: 'available'|'unavailable', description }
        // Client model:    { name, enabled, available, description } — normalize so
        // the badges actually light up (they were permanently gray before).
        setProtocols(data.protocols.map((p: Record<string, unknown>) => ({
          name: String(p.name ?? ''),
          enabled: p.enabled === undefined ? true : Boolean(p.enabled),
          available: p.available === undefined ? p.status === 'available' : Boolean(p.available),
          description: String(p.description ?? ''),
        })));
      }
    } catch {
      // Silent
    }
  }, []);

  // Start scan — proxy through API
  const startScan = useCallback(async () => {
    // 0.7.16 (audit F-11): clear any previous poll interval FIRST — a failed
    // start used to leave the previous interval running with no new owner.
    wasScanningRef.current = false;
    scanPollFailuresRef.current = 0;
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = undefined;
    }
    try {
      const res = await apiFetch(
        deviceApi('/discovery/scan/start'),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
      );
      if (res.ok) {
        const data = await res.json();
        if (mountedRef.current) {
          wasScanningRef.current = true;
          setScanState({
            scanning: true,
            scanId: data.scanId ?? null,
            totalIPs: data.totalIPs ?? 254,
            scannedIPs: 0,
            currentSubnet: '',
            phase: 'arp',
            devicesFound: 0,
            subnets: Array.isArray(data.subnets) ? data.subnets : [],
            protocolsUsed: [],
            elapsed: 0,
          });
        }
        // Start polling only if still mounted
        if (!mountedRef.current) return;
        wasScanningRef.current = true;
        scanPollFailuresRef.current = 0;
        if (pollTimerRef.current) clearInterval(pollTimerRef.current);
        pollTimerRef.current = setInterval(() => {
          pollScanStatus();
          pollDevices();
        }, POLL_INTERVAL);
        // Immediate first poll
        pollDevices();
      }
    } catch {
      // Discovery service may not be available
    }
  }, [pollScanStatus, pollDevices]);

  // Stop scan — proxy through API
  const stopScan = useCallback(async () => {
    try {
      await apiFetch(deviceApi('/discovery/scan/stop'), {
        method: 'POST',
      });
    } catch {
      // Silent
    }
    wasScanningRef.current = false;
    scanPollFailuresRef.current = 0;
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = undefined;
    }
    if (mountedRef.current) {
      setScanState(DEFAULT_SCAN_STATE);
    }
  }, []);

  // Auto-scan was removed (0.6.74) — it never persisted and re-scanned behind
  // the user's back. Scans are always explicit now.

  // Initial health check + periodic
  useEffect(() => {
    checkHealth();
    const id = setInterval(checkHealth, 15000);
    return () => clearInterval(id);
  }, [checkHealth]);

  // Periodic protocols polling (slower)
  useEffect(() => {
    if (!serviceAvailable) return;
    pollProtocols();
    const id = setInterval(pollProtocols, SLOW_POLL_INTERVAL);
    return () => clearInterval(id);
  }, [serviceAvailable, pollProtocols]);

  // Cleanup on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
    };
  }, []);

  return {
    scanState,
    discoveredDevices,
    serviceAvailable,
    protocols,
    startScan,
    stopScan,
  };
}