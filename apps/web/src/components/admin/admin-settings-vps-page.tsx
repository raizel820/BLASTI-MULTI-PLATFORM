'use client';

/**
 * Platform Settings → VPS & Dual-Node Server Status subsection page.
 * Single unified view: National Node + Oracle Node + Git/Rebuild + Packages.
 */

import { Server } from 'lucide-react';
import { AdminSettingsSectionPage } from '@/components/admin/admin-settings-section-page';
import { AdminDualNodesPanel } from '@/components/admin/admin-dual-nodes-panel';

export function AdminSettingsVpsPage() {
  return (
    <AdminSettingsSectionPage icon={Server} titleKey="settingsVps" descKey="settingsVpsDesc">
      <AdminDualNodesPanel />
    </AdminSettingsSectionPage>
  );
}
