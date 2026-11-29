/**
 * 0.6.129 — first-session / new-device gate for the new-user welcome dialog.
 *
 * The dialog must appear ONLY for the first session after the account is
 * created, or when the account is opened on a NEW device. The gate lives on
 * the server (DeviceRegistration.onboardingCompletedAt, per user+device —
 * see POST /api/user/onboarding/status|complete in apps/api), so the old
 * localStorage flag — which was shared by every account on the browser
 * profile and died with cleared storage — is gone.
 *
 * Device identity:
 *   - deviceId           = a UUID persisted in localStorage (getDeviceId(),
 *                          the same helper push registration uses): stable
 *                          across reloads/re-logins on the same browser.
 *   - deviceFingerprint  = a lightweight hash of stable browser traits: used
 *                          ONLY to recognize the same physical device after
 *                          its localStorage was wiped, through an already
 *                          completed row, so the dialog does not nag again.
 */

import { apiFetch } from '@/lib/api-fetch';
import { generateDeviceFingerprint, getDeviceId } from '@/lib/device-fingerprint';

type ReportPlatform = 'web' | 'electron' | 'android' | 'ios';

/** Shell detection for the onboarding-complete registration row. */
function detectPlatform(): ReportPlatform {
  if (typeof window === 'undefined') return 'web';
  const w = window as unknown as {
    electronAPI?: unknown;
    Capacitor?: { getPlatform?: () => string };
  };
  if (w.electronAPI) return 'electron';
  try {
    const native = w.Capacitor?.getPlatform?.();
    if (native === 'android' || native === 'ios') return native;
  } catch {
    /* non-native runtime */
  }
  return 'web';
}

export interface OnboardingStatusResult {
  /**
   * true → THIS device has never completed the welcome dialog for this
   * account (first session after creation, or first sign-in on a new device).
   */
  showOnboarding: boolean;
  /** Server response convenience — the authoritative per-device marker. */
  deviceOnboarded: boolean;
}

/**
 * Ask the server whether the welcome dialog should run on this device.
 * Fails CLOSED (no dialog) when the API is unreachable: the next healthy
 * session re-checks, and a stuck-open dialog loop is far worse than a
 * skipped first-session configuration (everything stays editable in the
 * settings pages either way).
 */
export async function fetchOnboardingStatus(): Promise<OnboardingStatusResult> {
  try {
    const [deviceId, deviceFingerprint] = await Promise.all([
      getDeviceId(),
      generateDeviceFingerprint(),
    ]);
    const res = await apiFetch('/api/user/onboarding/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId, deviceFingerprint }),
    });
    if (!res.ok) return { showOnboarding: false, deviceOnboarded: true };
    const data = (await res.json().catch(() => null)) as {
      showOnboarding?: boolean;
      deviceOnboarded?: boolean;
    } | null;
    return {
      showOnboarding: data?.showOnboarding === true,
      deviceOnboarded: data?.deviceOnboarded !== false,
    };
  } catch {
    return { showOnboarding: false, deviceOnboarded: true };
  }
}

/**
 * Mark THIS device onboarded. Called when the dialog finishes — both when
 * the user applied its settings AND when they skipped (skipping keeps the
 * account defaults; the dialog is a first-session experience, and every
 * setting it configures stays editable from the settings pages).
 */
export async function completeDeviceOnboarding(): Promise<void> {
  try {
    const [deviceId, deviceFingerprint] = await Promise.all([
      getDeviceId(),
      generateDeviceFingerprint(),
    ]);
    await apiFetch('/api/user/onboarding/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId, deviceFingerprint, platform: detectPlatform() }),
    });
  } catch {
    // Silent: the status check re-fires next session and heals the marker.
  }
}
