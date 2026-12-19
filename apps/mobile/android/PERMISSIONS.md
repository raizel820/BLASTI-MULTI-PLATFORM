# BLASTI Android Permissions

Since **0.7.05** the app ships as TWO Gradle flavors (`edition` dimension) and
the permission sets intentionally differ — one distribution, one permission set:

| Flavor | Distribution | Install permission | Manifest merged |
|---|---|---|---|
| `direct` | Website APK / desktop pair (self-hosted update delivery) | `REQUEST_INSTALL_PACKAGES` YES | `src/main` + `src/direct/AndroidManifest.xml` |
| `play` | Google Play AAB | `REQUEST_INSTALL_PACKAGES` NO | `src/main` only |

The Java-side update engine (`BlastiUpdateInstaller` — DownloadManager
download, package-installer intent, BLSTDLT1 delta patcher) lives ONLY in
`app/src/direct/java/` and is registered by `BlastiFlavorPlugins` (a no-op on
the play flavor). The play web export additionally aliases every
update/download/payment JS module to a stub (`apps/web/next.config.ts →
PLAY_EDITION_ALIASES`), so nothing update- or payment-related exists in the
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

## Important Notes

- Permissions are pre-configured in the Android project — no manual steps needed after `cap sync`
- `POST_NOTIFICATIONS` must also be requested at runtime (handled by the web app's native bridge)
- `CAMERA` must be requested at runtime when the user first tries to scan a QR code
- `USE_FULL_SCREEN_INTENT` requires user permission on Android 14+ (API 34)
- If Google Play Console ever shows the "What functions does your app
  provide? / Why do you need REQUEST_INSTALL_PACKAGES?" declaration form, the
  uploaded AAB still contains the permission — rebuild with
  `bun run mobile:aab:release` (which runs the play flavor + play web export)
  and verify: the merged play manifest has no install permission.
