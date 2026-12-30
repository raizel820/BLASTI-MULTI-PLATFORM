'use client';

import { Save, Loader2 } from 'lucide-react';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import type { TranslationKeys } from '@/i18n';

interface LegalSettingsSectionProps {
  t: (key: TranslationKeys) => string;
  legalName: string;
  legalServicePhone: string;
  legalAddress: string;
  legalNif: string;
  legalNis: string;
  legalRib: string;
  legalRcType: 'RC' | 'AUTO_ENTREPRENEUR';
  legalRc: string;
  legalSaving: boolean;
  setLegalName: (v: string) => void;
  setLegalServicePhone: (v: string) => void;
  setLegalAddress: (v: string) => void;
  setLegalNif: (v: string) => void;
  setLegalNis: (v: string) => void;
  setLegalRib: (v: string) => void;
  setLegalRcType: (v: 'RC' | 'AUTO_ENTREPRENEUR') => void;
  setLegalRc: (v: string) => void;
  onSave: () => void;
}

export function LegalSettingsSection({
  t,
  legalName,
  legalServicePhone,
  legalAddress,
  legalNif,
  legalNis,
  legalRib,
  legalRcType,
  legalRc,
  legalSaving,
  setLegalName,
  setLegalServicePhone,
  setLegalAddress,
  setLegalNif,
  setLegalNis,
  setLegalRib,
  setLegalRcType,
  setLegalRc,
  onSave,
}: LegalSettingsSectionProps) {
  return (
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
        onClick={onSave}
        disabled={legalSaving}
      >
        {legalSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
        {t('save')}
      </Button>
    </div>
  );
}
