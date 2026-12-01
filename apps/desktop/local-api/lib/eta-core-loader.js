/**
 * eta-core-loader.js — @blasti/eta-core resolver for the desktop local API.
 * ─────────────────────────────────────────────────────────────────────────────
 * The local API is plain Node/Electron JavaScript and cannot import TS, so
 * the shared ETA engine ships a committed CJS bundle
 * (packages/eta-core/dist/eta-core.cjs — rebuilt by `bun run build:dist` in
 * the package). Resolution order mirrors the binary-delta vendor pattern:
 *
 *   1. require('@blasti/eta-core/dist/eta-core.cjs')   — workspace link
 *   2. require('../../vendor/eta-core.cjs')            — packaged copy
 *      (prebuild.js vendors the bundle on every build; electron-builder
 *      allow-lists vendor/**)
 *
 * A module-level cache keeps one engine instance per process. When NEITHER
 * path resolves the loader returns null and every caller falls back to the
 * legacy closed-form estimate — the queue keeps working offline even if the
 * bundle is missing (graceful degradation, never a hard dependency).
 */

let cached = null
let resolved = false

function tryRequire(candidate) {
  try {
    const mod = require(candidate)
    return mod && typeof mod === 'object' ? mod : null
  } catch {
    return null
  }
}

function loadEtaCore() {
  if (resolved) return cached
  resolved = true
  cached =
    tryRequire('@blasti/eta-core/dist/eta-core.cjs') ||
    tryRequire('../../vendor/eta-core.cjs') ||
    tryRequire('../../vendor/eta-core') ||
    null
  if (cached) {
    console.log('[ETA-CORE] shared engine loaded (v2.0, deterministic-capable)')
  } else {
    console.warn('[ETA-CORE] shared engine NOT found — falling back to legacy closed-form ETA')
  }
  return cached
}

module.exports = { loadEtaCore }
