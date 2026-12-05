/**
 * resource-limits (0.6.154) — CPU/IO DEGRADATION WRAPPER for heavy child
 * processes on the small BLASTI VPS (2-OCPU ARM).
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * WHY: generating release APK/AAB on the VPS used to max the CPU and the
 * serving processes (web + API + socket.io) starved while Gradle ran. The
 * build itself moved to GitHub Actions (0.6.154) — but the VPS still runs
 * SIGNING (apksigner/jarsigner) and the manual AAB→APK bundletool conversion,
 * and any such Java process is capable of saturating a small box for minutes.
 *
 * WHAT "reasonable limits" means here (every layer degrades gracefully):
 *   • taskset -c <last-core> — the process may use ONE core only, and the
 *     LAST one, so core 0 keeps serving request handling untouched.
 *     (Skipped on single-core machines — pinning there would just waste a
 *     limiter without protecting anything.)
 *   • nice -n 19 — lowest CPU scheduling priority: the moment a serving
 *     process wants the core, the limiter's process yields immediately.
 *   • ionice -c 3 (idle) — disk reads/writes only when nothing else wants
 *     the disk.
 *   • JVM heap is capped per-tool where the tool supports it (jarsigner
 *     -J-Xmx512m; apksigner's wrapper manages its own heap and stays small).
 *
 * On non-Linux dev machines (or when the limiter binaries are absent) the
 * prefix is EMPTY — the caller runs the command unchanged, exactly like
 * before this module existed.
 */

import fs from 'fs'
import os from 'os'
import path from 'path'

export interface ResourceLimits {
  /** argv prefix to splice before the real command ([] = no limiting). */
  commandPrefix: string[]
  /** Human-readable summary for logs and the admin UI. */
  description: string
}

function probeBin(name: string): string | null {
  for (const dir of ['/usr/bin', '/bin', '/usr/local/bin']) {
    const candidate = path.join(dir, name)
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch { /* ignore probe errors */ }
  }
  return null
}

export function limitResources(): ResourceLimits {
  if (process.platform !== 'linux') {
    return { commandPrefix: [], description: 'no limits (non-Linux machine)' }
  }
  const prefix: string[] = []
  const parts: string[] = []
  const cpus = Math.max(os.cpus().length, 1)

  const taskset = probeBin('taskset')
  if (taskset && cpus > 1) {
    const core = cpus - 1 // keep core 0 for the serving processes
    prefix.push(taskset, '-c', String(core))
    parts.push(`CPU pinned to core ${core}`)
  }

  const nice = probeBin('nice')
  if (nice) {
    prefix.push(nice, '-n', '19')
    parts.push('nice 19 (lowest CPU priority)')
  }

  const ionice = probeBin('ionice')
  if (ionice) {
    prefix.push(ionice, '-c', '3')
    parts.push('IO idle class')
  }

  if (prefix.length === 0) {
    return { commandPrefix: [], description: 'no limiter tools available — running unmanaged' }
  }
  return { commandPrefix: prefix, description: parts.join(' + ') }
}
