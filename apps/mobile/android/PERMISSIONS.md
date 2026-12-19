# BLASTI Android Permissions

Since **0.7.05** the app ships as TWO Gradle flavors (`edition` dimension) and
the permission sets intentionally differ — one distribution, one permission set:

| Flavor | Distribution | Install permission | Ad ID | Manifest merged |
|---|---|---|---|---|
| `direct` | Website APK / desktop pair (self-hosted update delivery) | `REQUEST_INSTALL_PACKAGES` YES | `com.google.android.gms.permission.AD_ID` YES (full-fidelity analytics) | `src/main` + `src/direct/AndroidManifest.xml` |
| `play` | Google Play AAB | `REQUEST_INSTALL_PACKAGES` NO — **force-removed** | `AD_ID` + `ACCESS_ADSERVICES_*` NO — **force-removed** | `src/main` + `src/play/AndroidManifest.xml` |

**0.7.07 — FORCE-STRIP GUARANTEE.** The Android manifest merger combines the
flavor manifest with the manifests of EVERY dependency (Capacitor plugins,
library AARs), so a single dependency declaring `REQUEST_INSTALL_PACKAGES`
would silently reintroduce it into the Play bundle. `src/play/AndroidManifest.xml`
declares the permission with `tools:node="remove"`, which makes the merger
STRIP it from every play-flavor variant no matter which source declared it.
The play AAB therefore cannot carry the permission even if a future commit or
plugin adds one.

**0.7.07 — ADVERTISING ID (com.google.android.gms.permission.AD_ID).**
`firebase-analytics` (a direct `build.gradle` dependency) merges the ad-ID
permission from its own AAR manifest, so every historically built bundle
carried it and Play Console's Android-13 "Does your app use an advertising
ID?" declaration could only be answered YES. BLASTI shows no ads and does no
ad attribution — the play flavor now force-strips `AD_ID` AND the
Privacy-Sandbox pair (`ACCESS_ADSERVICES_AD_ID`,
`ACCESS_ADSERVICES_ATTRIBUTION`) the same way. Analytics keeps working (it
reports a zero string for the ad ID instead of the identifier — Google's
documented behavior). Play Console declaration: answer **NO** (لا).
The direct flavor keeps `AD_ID` for full-fidelity analytics (no Play
declaration applies to the website APK).

**0.7.07 — COMPLIANCE GATE.** `scripts/verify-play-bundle.mjs` scans the built
AAB (every zip entry inflated and byte-scanned) and FAILS the build if:

- `REQUEST_INSTALL_PACKAGES` appears anywhere (merged manifest, dex strings,
  resources, assets), or
- the merged manifest declares the advertising ID
  (`com.google.android.gms.permission.AD_ID`) or either Privacy-Sandbox
  permission (`ACCESS_ADSERVICES_AD_ID`, `ACCESS_ADSERVICES_ATTRIBUTION`) —
  manifest-scoped by design (the string also lives inside firebase-analytics
  bytecode as a runtime permission check, which is NOT a violation), or
- any real payment-engine literal ships (`/api/payment/create-checkout`,
  `/api/payment/checkout/`, `blasti://payment/result`), or
- the client self-update engine ships (`/api/app-versions/check` — updates of
  Play-distributed apps are managed by Google Play itself).

It runs automatically: after every play-flavor Gradle build (gradle.js →
`reportBundle`) and as an explicit GitHub Actions step in
`.github/workflows/build-installers.yml` (job `mobile-release-aab`).

The Java-side update engine (`BlastiUpdateInstaller` — DownloadManager
download, package-installer intent, BLSTDLT1 delta patcher) lives ONLY in
`app/src/direct/java/` and is registered by `BlastiFlavorPlugins` (a no-op on
the play flavor). The play web export additionally aliases every
update/download/payment JS module to a stub (`apps/web/next.config.ts →
PLAY_EDITION_ALIASES` — 0.7.07 extended it with `payment-realtime` (the
Chargily settlement toasts mounted once from client-boot-hardening) and
`payment-return-view`), so nothing update- or payment-related exists in the
Play bundle at all.

## Configured Permissions (shared main manifest — both flavors)

| Permission | Purpose |
|---|---|
| `INTERNET` | Network access for API calls and Socket.IO real-time updates |
| `ACCESS_NETWORK_STATE` | Detect network connectivity for offline/online status |
| `ACCESS_COARSE_LOCATION` | Nearby agencies + map picker (`@capacitor/geolocation`) |
| `ACCESS_FINE_LOCATION` | Nearby agencies + map picker (`@capacitor/geolocation`) |
| `VIBRATE` | Haptic feedback for turn alerts and queue notifications |
| `CAMERA` | QR code scanning at agencies |
| `WAKE_LOCK` | Wake device screen when a turn is called, even if screen is off |
| `USE_FULL_SCREEN_INTENT` | Show turn alert as full-screen intent (over lock screen) |
| `POST_NOTIFICATIONS` | Required on Android 13+ (API 33) to post push/local notifications |

## Flavor-only Permissions

| Permission | Flavor | Purpose |
|---|---|---|
| `REQUEST_INSTALL_PACKAGES` | `direct` only | Install the update APK downloaded from the BLASTI cloud (Admin → Public App Settings pusher). Google Play's sensitive-permission declaration questionnaire only applies to builds that carry this permission — the Play AAB must never include it. |
| `com.google.android.gms.permission.AD_ID` | `direct` only | Advertising ID — merged in by `firebase-analytics`; kept in the direct edition for full-fidelity analytics. Force-removed from the play edition (no ads, no ad attribution → Play Console Advertising-ID declaration answered NO). |
| `ACCESS_ADSERVICES_AD_ID` / `ACCESS_ADSERVICES_ATTRIBUTION` | `direct` only | Privacy Sandbox (AdServices) permissions merged alongside the ad ID; force-removed from the play edition. |

## Important Notes

- Permissions are pre-configured in the Android project — no manual steps needed after `cap sync`
- `POST_NOTIFICATIONS` must also be requested at runtime (handled by the web app's native bridge)
- `CAMERA` must be requested at runtime when the user first tries to scan a QR code
- `USE_FULL_SCREEN_INTENT` requires user permission on Android 14+ (API 34)
- If Google Play Console ever shows the "What functions does your app
  provide? / Why do you need REQUEST_INSTALL_PACKAGES?" declaration form, the
  uploaded AAB still contains the permission. Since 0.7.07 that should be
  impossible (force-strip + verifier), so it would mean the uploaded file is
  an OLD bundle: rebuild with `bun run mobile:aab:release` (play flavor +
  play web export), let `scripts/verify-play-bundle.mjs` pass, and upload the
  fresh bundle — then clear the stale declaration in Play Console.
