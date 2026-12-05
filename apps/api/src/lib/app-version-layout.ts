/**
 * app-version-layout (0.6.147) — CANONICAL folder layout of the app-versions
 * bucket + the ONE artifact-name classifier.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * 0.6.147 STORAGE REORGANIZATION (user request: "separate each file type in a
 * separated folder"): artifacts used to land flat inside the group folders
 * (app-versions/desktop/<file>, app-versions/mobile/<file>), mixing installers
 * with delta patches and release references in one directory. The bucket now
 * has a TYPE-AWARE hierarchy (paths below are RELATIVE TO the bucket root —
 * AppVersion.fileStorageKey / AppVersionDelta.fileStorageKey store exactly
 * these bucket-relative keys, the storage manager addresses files as
 * "app-versions/<key>"):
 *
 *   app-versions/
 *     desktop/
 *       installer/<platform>-<version>-<ts>-<name>.exe|msi|dmg|…   full installers
 *       patch/delta-<platform>-<from>-to-<to>-<ts>.patch           BLSTRLS1 patches
 *       ref/(asar|outref)-…|*.blockmap                             release refs
 *     mobile/
 *       release/apk/android-<version>-<ts>-<name>.apk              release APK (full edition)
 *       release/ipa/ios-…                                          iOS artifacts
 *       release/patch/delta-android-…                              release-APK deltas
 *       debug/apk/android-debug-…                                  debug-keystore APKs
 *       debug/patch/delta-android-debug-…                          debug-APK deltas
 *       play-store/aab/android-bundle-…                            Play-upload bundles
 *
 * EVERY writer (POST /upload, release-refs, the delta generator, the
 * server-side build register, scripts/gradle.js CLI registration and the
 * AAB→APK converter) builds its keys through artifactStorageKey() here, and
 * app-version-storage-migrate.ts moves pre-0.6.147 files into this layout at
 * boot (repointing the DB rows). Old flat keys KEEP RESOLVING through
 * resolveBinaryPath() so a failed/paused migration can never break downloads.
 *
 * The classifier (classifyBucketFile + the tolerant loose parser) moved here
 * from routes/app-versions.ts verbatim — it is shared by the walk, the
 * activate-file route, the cleanup planner and the migration, and there was a
 * second DRIFTED copy inside activate-file (0.6.134 regression: it omitted
 * 'android-bundle', so an AAB could never be activated by name parse).
 */

import fs from 'fs'
import path from 'path'
import os from 'os'
import { STORAGE_ROOT } from './storage'

/** The app-versions bucket root (UPLOAD_DIR in routes/app-versions.ts). */
export const APP_BUCKET_DIR = path.join(STORAGE_ROOT, 'app-versions')

/** Pre-Round-15 fallback location — kept readable so ancient rows keep downloading. */
export const LEGACY_UPLOAD_DIR = path.join(os.tmpdir(), 'blasti-app-uploads')

// ─── Layout model ───────────────────────────────────────────────────────────

export const ARTIFACT_GROUPS = ['desktop', 'mobile'] as const
export type ArtifactGroup = (typeof ARTIFACT_GROUPS)[number]

/** Mobile channel folders — the release channel a mobile artifact belongs to. */
export type MobileVariant = 'release' | 'debug' | 'play-store'

const DESKTOP_PLATFORMS = new Set(['windows', 'mac', 'linux', 'electron'])

/** Device group of a platform — null for unknown platforms. */
export function artifactGroupOf(platform: string): ArtifactGroup | null {
  if (DESKTOP_PLATFORMS.has(platform)) return 'desktop'
  if (platform === 'android' || platform === 'android-debug' || platform === 'android-bundle' || platform === 'ios') {
    return 'mobile'
  }
  return null
}

/** Mobile channel of a platform — null for desktop/unknown platforms. */
export function mobileVariantOf(platform: string): MobileVariant | null {
  switch (platform) {
    case 'android':
    case 'ios':
      return 'release'
    case 'android-debug':
      return 'debug'
    case 'android-bundle':
      return 'play-store'
    default:
      return null
  }
}

/** Per-platform file-type folder for INSTALLER artifacts (extension families). */
function installerTypeFolder(platform: string): string {
  switch (platform) {
    case 'android':
    case 'android-debug':
      return 'apk'
    case 'android-bundle':
      return 'aab'
    case 'ios':
      return 'ipa'
    default:
      return 'installer' // windows/mac/linux/electron — exe/dmg/deb/AppImage/…
  }
}

export type ArtifactKind = 'installer' | 'ref' | 'delta'

/**
 * The file-type folder for (platform, kind):
 *   installer → apk | aab | ipa | installer (desktop)
 *   delta     → patch  (BLSTDLT1/BLSTRLS1 .patch files)
 *   ref       → ref    (asar/outref snapshots + .blockmap companions)
 */
export function artifactTypeFolderOf(platform: string, kind: ArtifactKind): string | null {
  if (kind === 'delta') return 'patch'
  if (kind === 'ref') return 'ref'
  return installerTypeFolder(platform)
}

/**
 * Canonical bucket-relative storage key for a new artifact.
 * Returns null only for platforms outside the known set (callers validate the
 * platform before writing, so null is defensive only).
 */
export function artifactStorageKey(platform: string, kind: ArtifactKind, baseName: string): string | null {
  const group = artifactGroupOf(platform)
  if (!group) return null
  if (group === 'desktop') {
    return `desktop/${artifactTypeFolderOf(platform, kind)}/${baseName}`
  }
  const variant = mobileVariantOf(platform)
  if (!variant) return null
  return `mobile/${variant}/${artifactTypeFolderOf(platform, kind)}/${baseName}`
}

/**
 * Resolve a stored binary INSIDE the bucket (traversal-hardened). Storage
 * keys are bucket-relative ("mobile/release/apk/<name>", legacy
 * "desktop/<name>" or flat "<name>"). Falls back to the pre-Round-15 tmpdir
 * so binaries uploaded before the central-storage migration keep downloading.
 */
export function resolveArtifactPath(storageKey: string): string | null {
  const root = path.resolve(APP_BUCKET_DIR)
  const organized = path.resolve(root, storageKey)
  if (organized.startsWith(root + path.sep) && fs.existsSync(organized)) return organized
  const legacyRoot = path.resolve(LEGACY_UPLOAD_DIR)
  const legacy = path.resolve(legacyRoot, storageKey)
  if (legacy.startsWith(legacyRoot + path.sep) && fs.existsSync(legacy)) return legacy
  return null
}

// ─── Bucket file classification (moved verbatim from routes/app-versions.ts) ─
//
// ONE parser for every artifact naming convention this server writes:
//   installer  <platform>-<semver>-<ts>-<original>            (POST /upload)
//   ref        (asar|outref)-<platform>-<semver>-<ts>-<orig>  (release-refs)
//   delta      delta-<platform>-<from>-to-<to>-<ts>.patch     (delta generator)
//
// 'android-debug' is tested before 'android' (longer prefix wins) so a debug
// name can never be swallowed by the plain-android pattern. 0.6.134 —
// 'android-bundle' is tested before both (even longer prefix) so AAB files
// classify as the Play-upload platform, not as release APKs. Files matching NO
// convention fall through to the TOLERANT parser below — the bucket also
// holds RAW artifacts pushed before the naming convention existed (CI copies
// like "BLASTI-Setup-0.6.30.exe", "BLASTI-v0.6.30-debug.apk", "*.blockmap")
// and those MUST stay version-cleanable: the 0.6.40-and-older range delete
// used to skip every one of them (they were invisible to the scope planner)
// while the registry-based UI only offered the newest rows.

export const PLATFORMS_DESC = ['android-bundle', 'android-debug', 'android', 'ios', 'electron', 'windows', 'mac', 'linux']

export interface BucketFileClass {
  kind: ArtifactKind
  platform: string
  /** installer/ref: the artifact's own version. delta: the version patched FROM. */
  version: string
  /** delta only: the version the patch updates TO. */
  versionTo?: string
  /** 0.6.157 — 'google-play' marks the CI universal APK built FROM the Play
   *  AAB (payment-test sideload build). Only set when it differs from
   *  'standard'. */
  variant?: 'google-play'
}

/**
 * The Google-Play universal APK marker — CI names it
 * "android-<v>-<ts>-google-play.apk" (registerGooglePlayArtifact) and the
 * raw GitHub artifact is "BLASTI-v<v>-google-play.apk". Surfaced in the
 * Installers tab and the Storage Manager so the admin can tell the
 * Play-edition test build apart from the direct release APK.
 */
export function isGooglePlayArtifactName(baseName: string): boolean {
  return /-google-play\.apk$/i.test(baseName)
}

export function classifyBucketFile(baseName: string): BucketFileClass | null {
  const googlePlay = isGooglePlayArtifactName(baseName)
  const attach = (cls: BucketFileClass | null): BucketFileClass | null =>
    cls && googlePlay ? { ...cls, variant: 'google-play' as const } : cls
  for (const platform of PLATFORMS_DESC) {
    const md = new RegExp(`^delta-${platform}-(\\d+\\.\\d+\\.\\d+)-to-(\\d+\\.\\d+\\.\\d+)-\\d+\\.patch$`).exec(baseName)
    if (md) return attach({ kind: 'delta', platform, version: md[1], versionTo: md[2] })
    const mr = new RegExp(`^(?:asar|outref)-${platform}-(\\d+\\.\\d+\\.\\d+)-\\d+-.+`).exec(baseName)
    if (mr) return attach({ kind: 'ref', platform, version: mr[1] })
    const mi = new RegExp(`^${platform}-(\\d+\\.\\d+\\.\\d+)-\\d+-.+$`).exec(baseName)
    if (mi) return attach({ kind: 'installer', platform, version: mi[1] })
  }
  return attach(classifyLooseBucketFile(baseName))
}

// ─── Tolerant fallback (raw / pre-convention artifacts) ─────────────────────

/** First "X.Y.Z" token (1–3 digits per part) NOT embedded in a longer number
 *  — "BLASTI-Setup-0.6.30.exe" → 0.6.30, "BLASTI-v0.6.146-release.aab" → 0.6.146.
 *  0.6.147 — widened from {1,2}: the release train passed 3-digit patch
 *  numbers (0.6.100+) and the tolerant parser silently went blind on every
 *  raw artifact carrying one. Date-like tokens still never match (a 4-digit
 *  year is too long for {1,3}, and the trailing guard rejects shorter
 *  prefixes of longer numbers). */
const SEMVER_TOKEN_RE = /(?<!\d)(\d{1,3}\.\d{1,3}\.\d{1,3})(?!\d|\.\d)/

/** Legacy delta naming variants (no push timestamp): delta-<p>-<a>-to-<b>(-ts)?.patch */
const LOOSE_DELTA_RE = /^delta-([a-z-]+?)-(\d{1,3}\.\d{1,3}\.\d{1,3})-to-(\d{1,3}\.\d{1,3}\.\d{1,3})(?:-\d+)?\.patch$/i

/** Platform from a name TOKEN (checked before extensions; most specific first). */
const PLATFORM_TOKENS: Array<[RegExp, string]> = [
  [/android-bundle|[^a-z]aab/, 'android-bundle'],
  [/android-debug/, 'android-debug'],
  [/android|[^a-z]apk|[^a-z]apk$/, 'android'],
  [/(^|[^a-z])ios($|[^a-z])|[^a-z]ipa/, 'ios'],
  [/(^|[^a-z])(win32|win64|win|windows|nsis)($|[^a-z])/, 'windows'],
  [/(^|[^a-z])(mac|macos|osx|darwin)($|[^a-z])/, 'mac'],
  [/(^|[^a-z])(linux|appimage|debian)($|[^a-z])/, 'linux'],
  [/electron/, 'electron'],
]

/** Platform from the file EXTENSION (raw installer artifacts). */
const PLATFORM_EXTS: Array<[RegExp, string]> = [
  [/\.apk$/, 'android'],
  [/\.aab$/, 'android-bundle'],
  [/\.ipa$/, 'ios'],
  [/\.exe$|\.msi$/, 'windows'],
  [/\.dmg$|\.pkg$|\.app\.zip$|\.mac\.zip$/, 'mac'],
  [/\.appimage$|\.deb$|\.rpm$|\.snap$/, 'linux'],
]

function platformFromName(lower: string): string | null {
  for (const [re, platform] of PLATFORM_TOKENS) if (re.test(lower)) return platform
  return null
}

function platformFromExtension(lower: string): string | null {
  for (const [re, platform] of PLATFORM_EXTS) if (re.test(lower)) return platform
  return null
}

/**
 * Best-effort classification of files the strict conventions above reject:
 *   BLASTI-Setup-0.6.30.exe            → windows installer 0.6.30 (.exe)
 *   BLASTI-v0.6.30-debug.apk           → android-debug installer (.apk+debug)
 *   Blasti-0.6.30-arm64-mac.zip        → mac (token) installer
 *   BLASTI-Setup-0.6.30.exe.blockmap   → windows ref (blockmap artifact)
 *   delta-android-0.6.40-to-0.6.41.patch → legacy delta (no ts suffix)
 * Files with NO version token classify null on purpose — channel metadata
 * (latest.yml and friends) must survive every "old versions" sweep.
 */
function classifyLooseBucketFile(baseName: string): BucketFileClass | null {
  const lower = baseName.toLowerCase()

  const legacyDelta = LOOSE_DELTA_RE.exec(lower)
  if (legacyDelta && PLATFORMS_DESC.includes(legacyDelta[1])) {
    return { kind: 'delta', platform: legacyDelta[1], version: legacyDelta[2], versionTo: legacyDelta[3] }
  }

  const vm = SEMVER_TOKEN_RE.exec(lower)
  if (!vm) return null
  const version = vm[1]

  // .blockmap is a differential-download companion of a specific build — a
  // release REFERENCE, not an installer; resolve the platform from the inner
  // extension ("BLASTI-Setup-0.6.30.exe.blockmap" → .exe → windows).
  const isBlockmap = lower.endsWith('.blockmap')
  const probe = isBlockmap ? lower.slice(0, -'.blockmap'.length) : lower
  let platform = platformFromName(probe) ?? platformFromExtension(probe)
  // Debug APK convention ("BLASTI-v0.6.30-debug.apk") — same rule as the
  // storage-files extension fallback, so both views always agree.
  if (platform === 'android' && lower.includes('debug')) platform = 'android-debug'
  if (!platform) return null
  return { kind: isBlockmap ? 'ref' : 'installer', platform, version }
}

/**
 * Recursively walk the app-versions bucket (all layout generations: the NEW
 * type-aware hierarchy, the pre-0.6.147 group folders and the legacy flat
 * root). Every entry's storageKey is the bucket-relative POSIX path.
 */
export interface BucketFile {
  storageKey: string
  name: string
  /** 'desktop' | 'mobile' | '' (legacy flat root). */
  group: string
  /** Folder segments between the group and the file, joined ('release/apk', 'installer', '' …). */
  subpath: string
  size: number
  mtimeMs: number
}

export async function walkArtifactBucket(): Promise<BucketFile[]> {
  const root = path.resolve(APP_BUCKET_DIR)
  const out: BucketFile[] = []
  let entries: fs.Dirent[] = []
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true })
  } catch {
    return out // bucket missing — empty list
  }

  const stat = async (abs: string, segs: string[], name: string) => {
    try {
      const st = await fs.promises.stat(abs)
      if (!st.isFile()) return
      const group = segs[0] ?? ''
      const subpath = segs.slice(1).join('/')
      out.push({
        storageKey: [...segs, name].join('/'),
        name,
        group,
        subpath,
        size: st.size,
        mtimeMs: st.mtimeMs,
      })
    } catch { /* raced delete — skip */ }
  }

  const walk = async (dir: string, segs: string[], depth: number): Promise<void> => {
    let inner: fs.Dirent[] = []
    try {
      inner = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch { return }
    for (const f of inner) {
      if (f.isFile()) await stat(path.join(dir, f.name), segs, f.name)
    }
    // 4 folder levels below the bucket root are enough for every generation
    // of the layout (mobile/release/apk/<file> = 3).
    if (depth >= 4) return
    for (const d of inner) {
      if (d.isDirectory()) await walk(path.join(dir, d.name), [...segs, d.name], depth + 1)
    }
  }

  for (const e of entries) {
    if (e.isFile()) {
      await stat(path.join(root, e.name), [], e.name) // legacy flat binaries
    } else if (e.isDirectory()) {
      await walk(path.join(root, e.name), [e.name], 1)
    }
  }
  return out
}
