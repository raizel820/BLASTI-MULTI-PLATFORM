'use client';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import type { TranslationKeys } from '@/i18n';

export interface ServiceFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editing: boolean;
  lang: string;
  t: (key: TranslationKeys, params?: Record<string, string>) => string;
  svcName: string;
  setSvcName: (v: string) => void;
  svcNameAr: string;
  setSvcNameAr: (v: string) => void;
  svcNameFr: string;
  setSvcNameFr: (v: string) => void;
  svcPrefix: string;
  setSvcPrefix: (v: string) => void;
  svcPrice: string;
  setSvcPrice: (v: string) => void;
  priceRequired: boolean;
  svcDuration: string;
  setSvcDuration: (v: string) => void;
  svcPriority: string;
  setSvcPriority: (v: string) => void;
  onSave: () => void;
}

export function ServiceFormDialog({
  open,
  onOpenChange,
  editing,
  lang,
  t,
  svcName,
  setSvcName,
  svcNameAr,
  setSvcNameAr,
  svcNameFr,
  setSvcNameFr,
  svcPrefix,
  setSvcPrefix,
  svcPrice,
  setSvcPrice,
  priceRequired,
  svcDuration,
  setSvcDuration,
  svcPriority,
  setSvcPriority,
  onSave,
}: ServiceFormDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {editing ? t('edit') : t('addService')}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {editing ? t('edit') : t('addService')}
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
            <Label>{t('servicePrefix')}</Label>
            <Input
              value={svcPrefix}
              onChange={(e) => setSvcPrefix(e.target.value.toUpperCase())}
              placeholder="A"
              className="h-11 w-24"
              maxLength={3}
            />
          </div>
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
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t('cancel')}
          </Button>
          <Button
            className="bg-emerald-600 hover:bg-emerald-700 text-white"
            onClick={onSave}
          >
            {t('save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
