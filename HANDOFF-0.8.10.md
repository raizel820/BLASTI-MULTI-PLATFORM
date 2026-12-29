# BLASTI v0.8.10 — Machine Handoff Guide

This document summarizes the current state of **BLASTI (`0.8.10`, Android `versionCode 8010`)**, recent fixes, live infrastructure, and exact steps to continue development from a new machine.

> **Security Note:** Never commit SSH keys, `.jks` release keystores, `.env` files, or API tokens to Git. Transfer secrets separately via an encrypted channel / password manager.

---

## 1. Repository & Version

- **GitHub Remote:** `https://github.com/raizel820/BLASTI-MULTI-PLATFORM.git` (`master`)
- **Current Version:** `0.8.10` (`versionCode 8010`)
- **Updated Version Manifests:**
  - `package.json`
  - `apps/api/package.json`
  - `apps/desktop/package.json`
  - `apps/mobile/package.json`
  - `apps/web/package.json`
  - `apps/web/src/lib/version.ts`
  - `apps/mobile/android/app/build.gradle`

---

## 2. Architecture & Live Dual-Node Deployment

- **National Node (`blastidz.online` — `BLASTI_ROLE=national`):**
  - Runs `blasti-api` (Bun + Hono, port `3003`), PostgreSQL 16, and Caddy serving pre-built static web files from `/opt/blasti/web-static`.
  - **Important:** Do NOT run `next build` on the 2 GB National Node. Web exports are built on Oracle and pulled via SHA-256 verification.
- **Oracle Node (`downloads.blastidz.online`):**
  - Runs `blasti-oracle-mirror` (port `3004`) and Caddy.
  - Builds both `play` (Google Play compliance gate via `scripts/verify-play-bundle.mjs`) and `direct` static web exports.
  - Holds the Android signing keystore and JDK 21 / Android SDK in `/root/.blasti/signing/`.
  - Keeps legacy `0.7.26` rollback in `/opt/blasti`.
- **GitHub Actions Auto-Deploy:**
  - Uses only **2 GitHub Secrets**: `BLASTI_API_URL` (`https://blastidz.online`) and `BLASTI_DEPLOY_TOKEN`.

---

## 3. What Was Completed in `0.8.10`

### A. ETA Engine & Closing-Time Auto-Stop
- Fixed `owner-default` (`Service.durationMinutes`) being wiped out on cold start (`packages/eta-core/src/index.ts`, `stats.ts`).
- Fixed inverted `speedFactor` formula (`staffBase / svcBase`) in both Cloud (`apps/api/src/lib/eta-engine.ts`) and Desktop (`apps/desktop/local-api/lib/eta-local.js`).
- Raised `SLOT_DECAY` from `0.96` to `0.985`, excluded MAD outliers from `slotStats`, fixed `updateLogEwma` variance, and fixed `etaForJoin` returning total wait `p50` as `avgServiceTimeSeconds`.
- Rebuilt `packages/eta-core/dist/eta-core.cjs`.
- Added **Closing-Time Auto-Stop & Auto-Resume** (`workingHoursEnd + closingGraceMinutes`, default **20 min**):
  - Schema fields added to `packages/db/prisma/schema.prisma` (`Agency.autoStopBeforeClosing`, `Agency.closingGraceMinutes`, and `QueueSettings.autoStoppedForClosing*` kept separate from manual pause).
  - Helpers: `apps/api/src/lib/closing-time-gate.ts` and `apps/desktop/local-api/lib/closing-time-gate.js` (`Africa/Algiers` timezone + overnight shift support).
  - Wired into `reservations.ts`, `kiosk.ts`, `agency.ts`, `validations.ts`, and `agency-settings.tsx` UI.

### B. Queue, Concurrency & Fullscreen Reception Fixes
- Enabled real `etaForJoin()` on same-day online joins in `apps/api/src/routes/reservations.ts` (previously `scheduledJoin = !!targetDate` made it dead code).
- Scoped `postpone` atomic shift to same `serviceId` + `reservedDate` with collision-safe sentinel.
- Fixed `queue-claim.ts` to auto-complete `SERVING` as well as `CALLED`, and clear `Counter.currentReservationId` on `NO_CALLABLE`.
- Secured `POST /api/agency/queue/call/:id` in `apps/desktop/local-api/index.js` with `withQueueWriteLock`, `withOutboxTransaction`, OCC `updateMany`, and `TICKET_OWNED_ELSEWHERE` (`409`).
- Fixed `loadLocalCallCandidates` exclusivity for free-pool counters and removed premature `take: 200` before priority sorting.
- Fixed `agency-fullscreen.tsx`: removed dead/broken `queue`/`setQueue` (and stray `setQueue(entries)` crash in `fetchQueue()`), fixed invisible QR codes in dark mode (`bg-white`), added keyboard shortcuts (`Space`, `Enter`, `P`, `W`), enlarged waiting-row buttons (`h-8 w-8`), fixed RTL phone/print direction, and cleared expired incoming counter requests.

### C. Deferred Device Security & Smart TV Casting Upgrades
- Removed plaintext `deviceToken` from UDP `:3082` / HTTP pairing offers and `GET /public/device-status` (uses single-use `adoptionNonce` instead).
- Hardened `apps/desktop/local-api/lib/lan-authority.js`: removed tokenless `userId` mirror join, removed unverified offline JWT bypass (`AUTH_OFFLINE_UNVERIFIED`), and derived `ownerish` strictly from verified user role.
- Upgraded `apps/desktop/local-api/lib/cast-service.js`: strict private RFC1918 IP guard, Samsung Tizen ack/close + `:8002` support, LG webOS `client-key` persistence (`~/.blasti/tv-pairing-keys.json`) + `manifest`/`PROMPT`, and Roku ECP switched to Play-on-Roku `/input/15985`.

### D. Real-Time Latency & Live Chat Fixes
- **Stopped infinite 250 ms `eta:update` storm** in `apps/api/src/lib/realtime-emit.ts` (`if (type !== 'eta:update') scheduleEtaRecalculation(agencyId)`).
- Lowered `apps/api/src/lib/sync-notify.ts` flush interval from `700 ms` to `150 ms`.
- Fixed Firebase Admin hot-reload reuse bug in `apps/api/src/lib/notification-router.ts`.
- Added `agencyName` to `queue:called` event in `apps/api/src/routes/agency.ts`.
- Added `customer:${userId}` fan-out for `queue:*` in `apps/desktop/local-api/local-realtime.js`.
- Fixed `emitChatMessage` in `apps/api/src/routes/chat.ts` to include `sender` + `receipts: []` (prevents recipient `TypeError` crash).
- Imported missing `useLanguage` in `apps/web/src/components/agency/agency-chat.tsx`.
- Subscribed to `chat:message:updated` and switched receipt matching to `Set` in `apps/web/src/hooks/use-chat.ts`.

---

## 4. Next Steps on the New Machine

1. Clone the repo and install dependencies:
   ```bash
   git clone https://github.com/raizel820/BLASTI-MULTI-PLATFORM.git
   cd BLASTI-MULTI-PLATFORM
   bun install
   ```
2. **Before deploying `0.8.10` to production**, apply the Prisma schema update on the National Node PostgreSQL database:
   ```bash
   cd packages/db
   bunx prisma generate
   bunx prisma db push
   ```
   *(Adds `autoStopBeforeClosing`, `closingGraceMinutes`, and `autoStoppedForClosing*` columns.)*
3. Rebuild and deploy the web export from Oracle (never on the 2 GB National Node), and push `0.8.10` API changes.
4. Remaining optional follow-ups (documented from audits):
   - Add `_authReady` wait before room-join handlers in `apps/api/src/index.ts` and `local-realtime.js`.
   - Call `noteSyncChange()` post-commit in `apps/api/src/routes/reservations.ts` so Desktop receives online joins immediately instead of waiting for the 6–10 s pull interval.
   - Add `Promise.all` / deduping in `POST /api/agency/queue/call-next` pre-checks and reuse `nextReservation.user` for FCM push.
   - Remove `@unique` on `ChatAttachment.messageId` in both Prisma schemas to allow multi-attachment messages.
   - Authenticate UDP `:3081` election beacons with a shared workspace HMAC secret.
