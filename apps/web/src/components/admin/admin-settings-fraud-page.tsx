'use client';

/**
 * Platform Settings → Fraud Guard subsection page (0.6.164).
 * Thin wrapper: section shell + the AdminFraudGuard toggles + registry panel
 * (phone-hash registry / email normalization / disposable blocking /
 * fingerprinting / QR-code binding — see admin-fraud-guard.tsx).
 */

import { ShieldAlert } from 'lucide-react';
import { AdminSettingsSectionPage } from '@/components/admin/admin-settings-section-page';
import { AdminFraudGuard } from '@/components/admin/admin-fraud-guard';

export function AdminSettingsFraudPage() {
  return (
    <AdminSettingsSectionPage
      icon={ShieldAlert}
      titleKey="fraudGuardTitle"
      descKey="fraudGuardDesc"
    >
      <AdminFraudGuard />
    </AdminSettingsSectionPage>
  );
}
