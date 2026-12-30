/**
 * @blasti/api — Live Node Telemetry & Safe Debian Package Manager
 *
 * Used by BOTH:
 *   - National Node (`apps/api/src/routes/system-status.ts`, SUPER_ADMIN gated)
 *   - Oracle Public Mirror (`scripts/oracle-mirror-server.ts`, machine-token gated)
 *
 * Security invariants:
 *   - ZERO shell string interpolation — every subprocess uses `execFile` with argv arrays.
 *   - Strict Debian package name regex (`PACKAGE_NAME_RE`).
 *   - Protected critical packages cannot be uninstalled (prevents bricking SSH/OS/DB/Caddy).
 */

import { execFile } from 'child_process'
import { promisify } from 'util'
import fs from 'fs'
import os from 'os'

const execFileAsync = promisify(execFile)

export const PACKAGE_NAME_RE = /^[a-z0-9][a-z0-9.+\-:]{0,127}$/

const PROTECTED_EXACT = new Set([
  'openssh-server', 'openssh-client', 'openssh-sftp-server',
  'systemd', 'systemd-sysv', 'init', 'base-files', 'base-passwd',
  'sudo', 'bash', 'dash', 'coreutils', 'login', 'passwd', 'mount', 'util-linux',
  'apt', 'apt-utils', 'dpkg', 'tar', 'gzip', 'findutils', 'grep', 'sed',
  'libc6', 'libc-bin', 'libgcc-s1', 'libstdc++6',
  'ca-certificates', 'openssl', 'curl', 'ufw', 'iptables', 'iproute2', 'netplan.io', 'ifupdown',
  'caddy', 'postgresql', 'postgresql-16', 'postgresql-common', 'postgresql-client', 'postgresql-client-16',
  'docker-ce', 'docker-ce-cli', 'docker.io', 'containerd', 'containerd.io',
  'grub-pc', 'grub-efi-amd64', 'grub-efi-arm64', 'grub2-common', 'ubuntu-minimal', 'ubuntu-server',
])

const PROTECTED_PREFIXES = [
  'linux-image-',
  'linux-headers-',
  'linux-modules-',
  'linux-base',
  'libc6',
  'libssl',
  'libpam',
  'libsystemd',
  'libgnutls',
  'libcrypt',
  'libapt-',
  'postgresql-',
]

export function isValidPackageName(name: string): boolean {
  return PACKAGE_NAME_RE.test(name)
}

export function isProtectedPackage(name: string): boolean {
  const base = name.split(':')[0]
  if (PROTECTED_EXACT.has(base)) return true
  return PROTECTED_PREFIXES.some((p) => base.startsWith(p))
}

export interface InstalledPackage {
  name: string
  version: string
  availableVersion: string | null
  upgradable: boolean
  description: string
  protected: boolean
}

export interface ServiceStatus {
  name: string
  status: string
}

export interface RuntimeVersion {
  name: string
  installed: boolean
  version: string | null
}

export interface NodeSnapshot {
  role: 'national' | 'oracle'
  online: boolean
  hostname: string
  distro: string | null
  kernel: string
  arch: string
  uptimeSec: number
  cpu: { model: string; cores: number; loadAvg: number[]; usagePct?: number | null }
  memory: { totalMb: number; usedMb: number; availableMb: number; usagePct: number }
  disk: { totalGb: number; usedGb: number; freeGb: number; usagePct: number } | null
  services: ServiceStatus[]
  runtimes: RuntimeVersion[]
  packageStats: { total: number; upgradable: number }
  checkedAt: string
}

function readDistro(): string | null {
  try {
    const txt = fs.readFileSync('/etc/os-release', 'utf8')
    return /^PRETTY_NAME="?([^"\n]+)"?/m.exec(txt)?.[1] ?? null
  } catch {
    return null
  }
}

// 0.8.10 — steady-state rolling /proc/stat CPU% (zero blocking sleep / zero spawn spike)
let rollingCpuSample: { idle: number; total: number; at: number } | null = null
let rollingCpuPct: number | null = null

function readRollingCpuPct(): number | null {
  try {
    const firstLine = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0]
    if (!firstLine.startsWith('cpu ')) return null
    const cols = firstLine.trim().split(/\s+/).slice(1).map(Number)
    if (cols.length < 4) return null
    const [user, nice, sys, idle, iowait = 0, irq = 0, softirq = 0, steal = 0] = cols
    const cur = {
      idle: idle + iowait,
      total: user + nice + sys + idle + iowait + irq + softirq + steal,
      at: Date.now(),
    }
    if (!rollingCpuSample) {
      rollingCpuSample = cur
      const cores = os.cpus()?.length || 1
      return Math.min(100, Math.round((os.loadavg()[0] / cores) * 100))
    }
    if (cur.at - rollingCpuSample.at < 5000 && rollingCpuPct !== null) {
      return rollingCpuPct
    }
    const dTotal = cur.total - rollingCpuSample.total
    const dIdle = cur.idle - rollingCpuSample.idle
    if (dTotal <= 0) return rollingCpuPct
    rollingCpuPct = Math.max(0, Math.min(100, Math.round(((dTotal - dIdle) / dTotal) * 1000) / 10))
    rollingCpuSample = cur
    return rollingCpuPct
  } catch {
    const cores = os.cpus()?.length || 1
    return Math.min(100, Math.round((os.loadavg()[0] / cores) * 100))
  }
}

function readMemory() {
  const total = os.totalmem()
  const free = os.freemem()
  let available = free
  try {
    const meminfo = fs.readFileSync('/proc/meminfo', 'utf8')
    const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(meminfo)
    if (m) available = Number.parseInt(m[1], 10) * 1024
  } catch { /* fallback to os.freemem() */ }
  const used = Math.max(0, total - available)
  return {
    totalMb: Math.round(total / (1024 * 1024)),
    usedMb: Math.round(used / (1024 * 1024)),
    availableMb: Math.round(available / (1024 * 1024)),
    usagePct: total > 0 ? Math.round((used / total) * 100) : 0,
  }
}

async function readDisk(): Promise<NodeSnapshot['disk']> {
  try {
    const { stdout } = await execFileAsync('df', ['-k', '/'], { timeout: 5000 })
    const line = stdout.trim().split('\n')[1]
    if (!line) return null
    const parts = line.trim().split(/\s+/)
    const totalKb = Number.parseInt(parts[1] || '0', 10)
    const usedKb = Number.parseInt(parts[2] || '0', 10)
    const availKb = Number.parseInt(parts[3] || '0', 10)
    if (!totalKb) return null
    return {
      totalGb: Math.round((totalKb / (1024 * 1024)) * 10) / 10,
      usedGb: Math.round((usedKb / (1024 * 1024)) * 10) / 10,
      freeGb: Math.round((availKb / (1024 * 1024)) * 10) / 10,
      usagePct: Math.round((usedKb / totalKb) * 100),
    }
  } catch {
    return null
  }
}

async function checkService(name: string): Promise<ServiceStatus> {
  try {
    const { stdout } = await execFileAsync('systemctl', ['is-active', name], { timeout: 4000 })
    return { name, status: stdout.trim() || 'unknown' }
  } catch (err: unknown) {
    const e = err as { stdout?: string }
    const out = typeof e.stdout === 'string' ? e.stdout.trim() : ''
    return { name, status: out || 'inactive' }
  }
}

async function probeRuntime(name: string, cmd: string, args: string[]): Promise<RuntimeVersion> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { timeout: 4000 })
    const line = (stdout || stderr).trim().split('\n')[0]?.trim() || null
    return { name, installed: true, version: line }
  } catch {
    return { name, installed: false, version: null }
  }
}

async function getUpgradableMap(): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  try {
    const { stdout } = await execFileAsync('apt', ['list', '--upgradable'], {
      timeout: 15000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' },
    })
    for (const line of stdout.split('\n')) {
      // Format: pkg/noble-updates 1.2.3-4 amd64 [upgradable from: 1.2.3-1]
      const m = /^([^/\s]+)\/\S+\s+(\S+)\s+\S+\s+\[upgradable/i.exec(line.trim())
      if (m) map.set(m[1], m[2])
    }
  } catch { /* non-fatal */ }
  return map
}

export async function listInstalledPackages(): Promise<InstalledPackage[]> {
  const upgradable = await getUpgradableMap()
  const packages: InstalledPackage[] = []
  try {
    const { stdout } = await execFileAsync(
      'dpkg-query',
      ['-W', '-f=${Package}\t${Version}\t${Status}\t${binary:Summary}\n'],
      { timeout: 15000, maxBuffer: 16 * 1024 * 1024 },
    )
    for (const line of stdout.split('\n')) {
      if (!line) continue
      const [name, version, status, ...descParts] = line.split('\t')
      if (!name || !version || status !== 'install ok installed') continue
      const avail = upgradable.get(name) ?? upgradable.get(name.split(':')[0]) ?? null
      packages.push({
        name,
        version,
        availableVersion: avail,
        upgradable: Boolean(avail),
        description: descParts.join(' ').slice(0, 180),
        protected: isProtectedPackage(name),
      })
    }
  } catch (err) {
    console.warn('[node-packages] dpkg-query failed:', err instanceof Error ? err.message : err)
  }
  packages.sort((a, b) => {
    if (a.upgradable !== b.upgradable) return a.upgradable ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  return packages
}

export async function collectNodeSnapshot(role: 'national' | 'oracle'): Promise<NodeSnapshot> {
  const serviceNames =
    role === 'national'
      ? ['blasti-api', 'postgresql', 'caddy', 'blasti-memguard.timer', 'blasti-vault']
      : ['blasti-oracle-mirror', 'caddy', 'blasti-api', 'blasti-web', 'docker', 'blasti-watcher.timer']

  const [disk, services, runtimes, packages] = await Promise.all([
    readDisk(),
    Promise.all(serviceNames.map(checkService)),
    Promise.all([
      probeRuntime('Bun', '/usr/local/bin/bun', ['--version']),
      probeRuntime('Node.js', 'node', ['--version']),
      probeRuntime('Caddy', 'caddy', ['version']),
      probeRuntime('PostgreSQL', 'psql', ['--version']),
      probeRuntime('Docker', 'docker', ['--version']),
      probeRuntime('Git', 'git', ['--version']),
    ]),
    listInstalledPackages(),
  ])

  return {
    role,
    online: true,
    hostname: os.hostname(),
    distro: readDistro(),
    kernel: os.release(),
    arch: os.arch(),
    uptimeSec: Math.round(os.uptime()),
    cpu: {
      model: os.cpus()[0]?.model ?? 'unknown',
      cores: os.cpus().length,
      loadAvg: os.loadavg().map((n) => Math.round(n * 100) / 100),
      usagePct: readRollingCpuPct(),
    },
    memory: readMemory(),
    disk,
    services,
    runtimes: runtimes.filter((r) => r.installed),
    packageStats: {
      total: packages.length,
      upgradable: packages.filter((p) => p.upgradable).length,
    },
    checkedAt: new Date().toISOString(),
  }
}

export interface PackageActionResult {
  success: boolean
  packageName: string
  action: 'update' | 'uninstall'
  output?: string
  error?: string
  statusCode?: number
}

export async function updateSystemPackage(packageName: string): Promise<PackageActionResult> {
  const pkg = packageName.trim()
  if (!isValidPackageName(pkg)) {
    return { success: false, packageName: pkg, action: 'update', error: 'Invalid package name', statusCode: 400 }
  }
  const env = { ...process.env, DEBIAN_FRONTEND: 'noninteractive', LC_ALL: 'C' }
  try {
    await execFileAsync('apt-get', ['update', '-qq'], { timeout: 120_000, env })
    const { stdout, stderr } = await execFileAsync(
      'apt-get',
      [
        'install',
        '-y',
        '--only-upgrade',
        '-o', 'Dpkg::Options::=--force-confdef',
        '-o', 'Dpkg::Options::=--force-confold',
        pkg,
      ],
      { timeout: 240_000, maxBuffer: 8 * 1024 * 1024, env },
    )
    return {
      success: true,
      packageName: pkg,
      action: 'update',
      output: `${stdout}\n${stderr}`.trim().slice(-2000),
    }
  } catch (err: unknown) {
    const e = err as { message?: string; stdout?: string; stderr?: string }
    const details = `${e.stderr || ''}\n${e.stdout || ''}`.trim() || e.message || 'apt-get update failed'
    return {
      success: false,
      packageName: pkg,
      action: 'update',
      error: details.slice(-1500),
      statusCode: 500,
    }
  }
}

export async function uninstallSystemPackage(packageName: string): Promise<PackageActionResult> {
  const pkg = packageName.trim()
  if (!isValidPackageName(pkg)) {
    return { success: false, packageName: pkg, action: 'uninstall', error: 'Invalid package name', statusCode: 400 }
  }
  if (isProtectedPackage(pkg)) {
    return {
      success: false,
      packageName: pkg,
      action: 'uninstall',
      error: `Package "${pkg}" is protected (core OS / SSH / DB / web gateway) and cannot be uninstalled from the UI.`,
      statusCode: 403,
    }
  }
  const env = { ...process.env, DEBIAN_FRONTEND: 'noninteractive', LC_ALL: 'C' }
  try {
    const { stdout, stderr } = await execFileAsync(
      'apt-get',
      ['remove', '-y', pkg],
      { timeout: 180_000, maxBuffer: 8 * 1024 * 1024, env },
    )
    return {
      success: true,
      packageName: pkg,
      action: 'uninstall',
      output: `${stdout}\n${stderr}`.trim().slice(-2000),
    }
  } catch (err: unknown) {
    const e = err as { message?: string; stdout?: string; stderr?: string }
    const details = `${e.stderr || ''}\n${e.stdout || ''}`.trim() || e.message || 'apt-get remove failed'
    return {
      success: false,
      packageName: pkg,
      action: 'uninstall',
      error: details.slice(-1500),
      statusCode: 500,
    }
  }
}
