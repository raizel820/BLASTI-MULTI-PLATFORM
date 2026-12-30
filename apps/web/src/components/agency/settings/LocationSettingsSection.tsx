'use client';

import type { MutableRefObject } from 'react';
import { MapPin, Save, Loader2 } from 'lucide-react';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { MapLocationPicker } from '@/components/shared/map/map-location-picker';
import { GpsAddressButton, type GpsFillOutcome } from '@/components/shared/map/gps-address-button';
import type { GeocodeComponents } from '@/lib/map';
import { WilayaSelect, CommuneSelect } from '@/components/shared/algeria-location-selects';
import type { TranslationKeys } from '@/i18n';

interface LocationSettingsSectionProps {
  t: (key: TranslationKeys) => string;
  lang: 'ar' | 'fr' | 'en';
  locLatitude: number | null;
  locLongitude: number | null;
  locAddress: string;
  locWilaya: string;
  locCommune: string;
  locPostalCode: string;
  locSaving: boolean;
  locWilayaCodeRegex: RegExp;
  lastLocPinAtRef: MutableRefObject<number>;
  lastLocWilayaEditAtRef: MutableRefObject<number>;
  setLocLatitude: (v: number | null) => void;
  setLocLongitude: (v: number | null) => void;
  setLocSource: (v: string) => void;
  setLocAddress: (v: string) => void;
  setLocWilaya: (v: string) => void;
  setLocCommune: (v: string) => void;
  setLocPostalCode: (v: string) => void;
  onDetectedAddress: (components: GeocodeComponents) => void;
  onGpsOutcome: (outcome: GpsFillOutcome) => void;
  onSave: () => void;
}

export function LocationSettingsSection({
  t,
  lang,
  locLatitude,
  locLongitude,
  locAddress,
  locWilaya,
  locCommune,
  locPostalCode,
  locSaving,
  locWilayaCodeRegex,
  lastLocPinAtRef,
  lastLocWilayaEditAtRef,
  setLocLatitude,
  setLocLongitude,
  setLocSource,
  setLocAddress,
  setLocWilaya,
  setLocCommune,
  setLocPostalCode,
  onDetectedAddress,
  onGpsOutcome,
  onSave,
}: LocationSettingsSectionProps) {
  return (
    <div className="space-y-4">
      <p className="text-xs text-muted-foreground -mt-1 mb-2">{t('locationSettingsDesc')}</p>
      <MapLocationPicker
        value={{ latitude: locLatitude, longitude: locLongitude }}
        onChange={(lat, lng) => {
          lastLocPinAtRef.current = Date.now();
          setLocLatitude(lat);
          setLocLongitude(lng);
        }}
        onLocationSource={(source) => setLocSource(source)}
        addressFields={{ onDetected: onDetectedAddress }}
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
        <div className="flex justify-end">
          <GpsAddressButton onFilled={onGpsOutcome} />
        </div>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="space-y-2">
          <Label className="text-sm">{t('location.wilaya')}</Label>
          <WilayaSelect
            value={locWilaya}
            onValueChange={(code) => {
              if (code === locWilaya) return;
              lastLocWilayaEditAtRef.current = Date.now();
              setLocWilaya(code);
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
            if (value.trim().length >= 2) {
              const digits = value.replace(/\D/g, '');
              const prefix = digits.slice(0, 2);
              if (locWilayaCodeRegex.test(prefix) && prefix !== locWilaya) {
                lastLocWilayaEditAtRef.current = Date.now();
                setLocWilaya(prefix);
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
        onClick={onSave}
        disabled={locSaving}
      >
        {locSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
        {t('saveLocation')}
      </Button>
    </div>
  );
}
