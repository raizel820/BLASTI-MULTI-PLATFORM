'use client';

/**
 * AdminSettingsEnvPage (0.6.156) — Platform Settings → Environment Manager.
 * Thin wrapper: shared section-page shell + AdminEnvManager.
 */

import { FileCog } from 'lucide-react';
import { AdminSettingsSectionPage } from '@/components/admin/admin-settings-section-page';
import { AdminEnvManager } from '@/components/admin/admin-env-manager';

export function AdminSettingsEnvPage() {
  return (
    <AdminSettingsSectionPage icon={FileCog} titleKey="settingsEnvSub" descKey="settingsEnvSubDesc">
      <AdminEnvManager />
    </AdminSettingsSectionPage>
  );
}

export default AdminSettingsEnvPage;
