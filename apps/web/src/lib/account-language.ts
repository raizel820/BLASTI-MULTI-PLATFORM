/**
 * 0.6.129 — single enforcement path for an ACCOUNT language change made
 * outside the settings language picker: the first-session welcome dialog and
 * the agency owner account-preferences row.
 *
 * A language lives on three surfaces and all three must move together:
 *   1. the pre-login external store + `blasti-lang` localStorage (setLanguage),
 *   2. the authed store user row (useLanguage resolves user.language FIRST —
 *      stale rows would keep the old UI language),
 *   3. the server account row (PATCH /api/user/profile), so other devices
 *      and reloads inherit the choice.
 * The profile-refresher guard (markLocalLanguageMutation) is armed first so
 * an in-flight refresh cannot clobber the adopted choice before the PATCH
 * settles.
 */

import { useAppStore } from '@/store/use-app-store';
import { setLanguage } from '@/hooks/use-language';
import type { Language } from '@/i18n';
import { markLocalLanguageMutation } from '@/lib/user-store-refresh';
import { apiFetch } from '@/lib/api-fetch';

const ACCOUNT_LANGUAGES = ['ar', 'fr', 'en'];

export async function applyAccountLanguage(lang: string): Promise<void> {
  if (!ACCOUNT_LANGUAGES.includes(lang)) return;
  markLocalLanguageMutation();
  setLanguage(lang as Language);
  const { user, setUser } = useAppStore.getState();
  if (user) setUser({ ...user, language: lang as Language });
  try {
    await apiFetch('/api/user/profile', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: user?.id, language: lang }),
    });
  } catch {
    // Silent — the local choice is already enforced; the server row
    // converges on the next successful profile save.
  }
}
