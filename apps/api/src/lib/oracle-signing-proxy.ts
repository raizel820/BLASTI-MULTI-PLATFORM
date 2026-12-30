/**
 * Oracle Node Signing Proxy (0.8.10)
 * ─────────────────────────────────────────────────────────────────────────────
 * Keeps release keystores, JDK 21, and Android SDK strictly on the Oracle
 * build/signing node (`downloads.blastidz.online` / `blasti-oracle-mirror`),
 * while allowing the lightweight National Node (`blastidz.online`) Admin UI
 * to inspect real toolchain/keystore readiness, verify the key, and sign
 * unsigned CI-built APK/AAB artifacts remotely.
 *
 * SECURITY:
 *   - Authenticates strictly with `x-deploy-token` (`BLASTI_DEPLOY_TOKEN` / `DEPLOY_TOKEN`).
 *   - Zero keystores or passwords ever leave the Oracle node.
 */

import fs from 'fs'

export interface OracleSigningStatus {
  reachable: boolean
  configured: boolean
  signing: {
    fileName: string
    storedAs: string
    fileSize: number | null
    storeType: string
    keyAlias: string
    storePasswordSet: boolean
    keyPasswordSet: boolean
    sha256: string | null
    verified: boolean | null
    updatedAt: string | null
  } | null
  buildSource: 'uploaded' | 'stable' | 'none'
  stableKeyPresent: boolean
  rawKeystoreFiles: string[]
  javaAvailable: boolean
  javaVersion: string | null
  sdkAvailable: boolean
  keytoolAvailable: boolean
  jarsignerAvailable: boolean
  apksignerAvailable: boolean
  apksignerSource: string | null
  security?: {
    encryptedAtRest: boolean
    keystoreOutsideRepo: boolean
    keystoreDir: string
    masterKeySource: 'env' | 'file' | 'none'
    masterKeyPath: string
    permissions: { keystore: string | null; config: string | null; masterKey: string | null }
    warnings: string[]
  }
  migrationWarnings?: string[]
  executionNode: 'oracle'
  error?: string
  checkedAt: string
}

function oracleBaseUrl(): string {
  const raw = (process.env.ORACLE_DEPLOY_URL || process.env.ORACLE_API_URL || '').trim()
  return raw ? raw.replace(/\/+$/, '') : ''
}

function deployToken(): string {
  return (process.env.BLASTI_DEPLOY_TOKEN || process.env.DEPLOY_TOKEN || '').trim()
}

export function isOracleSigningConfigured(): boolean {
  return Boolean(oracleBaseUrl() && deployToken())
}

let statusCache: { data: OracleSigningStatus; at: number } | null = null
const STATUS_CACHE_MS = 20_000

export async function fetchOracleSigningStatus(forceRefresh = false): Promise<OracleSigningStatus | null> {
  const base = oracleBaseUrl()
  const token = deployToken()
  if (!base || !token) return null

  if (!forceRefresh && statusCache && Date.now() - statusCache.at < STATUS_CACHE_MS) {
    return statusCache.data
  }

  try {
    const res = await fetch(`${base}/api/dual-node/signing/status`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'x-deploy-token': token,
      },
      signal: AbortSignal.timeout(12_000),
    })
    const json = (await res.json().catch(() => ({}))) as Partial<OracleSigningStatus> & {
      success?: boolean
      error?: string
    }
    if (!res.ok || !json.success) {
      return {
        reachable: false,
        configured: false,
        signing: null,
        buildSource: 'none',
        stableKeyPresent: false,
        rawKeystoreFiles: [],
        javaAvailable: false,
        javaVersion: null,
        sdkAvailable: false,
        keytoolAvailable: false,
        jarsignerAvailable: false,
        apksignerAvailable: false,
        apksignerSource: null,
        executionNode: 'oracle',
        error: json.error || `Oracle signing status responded HTTP ${res.status}`,
        checkedAt: new Date().toISOString(),
      }
    }
    const data: OracleSigningStatus = {
      reachable: true,
      configured: Boolean(json.configured),
      signing: json.signing ?? null,
      buildSource: json.buildSource ?? 'none',
      stableKeyPresent: Boolean(json.stableKeyPresent),
      rawKeystoreFiles: Array.isArray(json.rawKeystoreFiles) ? json.rawKeystoreFiles : [],
      javaAvailable: Boolean(json.javaAvailable),
      javaVersion: json.javaVersion ?? null,
      sdkAvailable: Boolean(json.sdkAvailable),
      keytoolAvailable: Boolean(json.keytoolAvailable),
      jarsignerAvailable: Boolean(json.jarsignerAvailable),
      apksignerAvailable: Boolean(json.apksignerAvailable),
      apksignerSource: json.apksignerSource ?? null,
      security: json.security,
      migrationWarnings: Array.isArray(json.migrationWarnings) ? json.migrationWarnings : [],
      executionNode: 'oracle',
      checkedAt: json.checkedAt || new Date().toISOString(),
    }
    statusCache = { data, at: Date.now() }
    return data
  } catch (err) {
    return {
      reachable: false,
      configured: false,
      signing: null,
      buildSource: 'none',
      stableKeyPresent: false,
      rawKeystoreFiles: [],
      javaAvailable: false,
      javaVersion: null,
      sdkAvailable: false,
      keytoolAvailable: false,
      jarsignerAvailable: false,
      apksignerAvailable: false,
      apksignerSource: null,
      executionNode: 'oracle',
      error: err instanceof Error ? err.message : 'Failed to reach Oracle signing node',
      checkedAt: new Date().toISOString(),
    }
  }
}

export async function verifyOracleSigningKey(): Promise<{
  ok: boolean
  status: number
  payload: Record<string, unknown>
}> {
  const base = oracleBaseUrl()
  const token = deployToken()
  if (!base || !token) {
    return {
      ok: false,
      status: 503,
      payload: {
        success: false,
        error: 'Oracle signing node is not configured (ORACLE_DEPLOY_URL / BLASTI_DEPLOY_TOKEN missing).',
      },
    }
  }
  try {
    const res = await fetch(`${base}/api/dual-node/signing/verify`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'x-deploy-token': token,
      },
      signal: AbortSignal.timeout(30_000),
    })
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
    statusCache = null // bust cache after verify
    return { ok: res.ok && json.success === true, status: res.status, payload: json }
  } catch (err) {
    return {
      ok: false,
      status: 502,
      payload: {
        success: false,
        error: err instanceof Error ? err.message : 'Failed to reach Oracle signing node',
      },
    }
  }
}

export interface RemoteSignResult {
  buffer: Buffer
  sha256: string
  signatureStatus: string
  signatureTool: string
  signingKeySource: string
  signingKeyAlias: string
  signingKeySha256: string
}

export async function signArtifactOnOracle(params: {
  kind: 'release-apk' | 'release-aab'
  version: string
  filePath: string
  fileName: string
}): Promise<RemoteSignResult> {
  const base = oracleBaseUrl()
  const token = deployToken()
  if (!base || !token) {
    throw new Error('Oracle signing node is not configured (ORACLE_DEPLOY_URL / BLASTI_DEPLOY_TOKEN missing).')
  }

  const rawBytes = fs.readFileSync(params.filePath)
  const form = new FormData()
  form.append('kind', params.kind)
  form.append('version', params.version)
  form.append('file', new Blob([rawBytes]), params.fileName)

  const res = await fetch(`${base}/api/dual-node/signing/sign-artifact`, {
    method: 'POST',
    headers: { 'x-deploy-token': token },
    body: form,
    signal: AbortSignal.timeout(10 * 60_000),
  })

  if (!res.ok) {
    const errJson = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(errJson.error || `Oracle signing failed with HTTP ${res.status}`)
  }

  const arr = await res.arrayBuffer()
  const buffer = Buffer.from(arr)
  return {
    buffer,
    sha256: res.headers.get('x-artifact-sha256') || '',
    signatureStatus: res.headers.get('x-signature-status') || 'signed',
    signatureTool: res.headers.get('x-signature-tool') || 'oracle-remote',
    signingKeySource: res.headers.get('x-signing-key-source') || 'oracle',
    signingKeyAlias: res.headers.get('x-signing-key-alias') || '',
    signingKeySha256: res.headers.get('x-signing-key-sha256') || '',
  }
}

export interface RemoteVerifyResult {
  ok: boolean
  status: string
  reason: string
  tool?: string
  signerSha256?: string | null
}

/**
 * 0.8.10 — Verify a registered APK/AAB residing on the National Node by
 * forwarding it to Oracle (which owns JDK 21, apksigner, jarsigner, and the
 * release keystore). The keystore never leaves Oracle.
 */
export async function verifyArtifactOnOracle(params: {
  kind: 'apk' | 'aab'
  filePath: string
  fileName: string
}): Promise<RemoteVerifyResult> {
  const base = oracleBaseUrl()
  const token = deployToken()
  if (!base || !token) {
    throw new Error('Oracle signing node is not configured (ORACLE_DEPLOY_URL / BLASTI_DEPLOY_TOKEN missing).')
  }
  const rawBytes = fs.readFileSync(params.filePath)
  const form = new FormData()
  form.append('kind', params.kind)
  form.append('file', new Blob([rawBytes]), params.fileName)

  const res = await fetch(`${base}/api/dual-node/signing/verify-artifact`, {
    method: 'POST',
    headers: { 'x-deploy-token': token },
    body: form,
    signal: AbortSignal.timeout(5 * 60_000),
  })
  const json = (await res.json().catch(() => ({}))) as {
    success?: boolean
    error?: string
    result?: RemoteVerifyResult
  }
  if (!res.ok || !json.success || !json.result) {
    throw new Error(json.error || `Oracle signature verification failed (HTTP ${res.status})`)
  }
  return json.result
}
