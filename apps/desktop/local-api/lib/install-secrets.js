// 0.7.11 — س3-14 (audit): per-installation fallback secrets.
//
// The desktop used to fall back to HARD-CODED development secrets when
// NEXTAUTH_SECRET was absent (`blast1-d3v-s3cr3t-k3y-f0r-d3v3l0pm3nt-0nly`
// for customer-session JWT verification and `blast1-qr-dev-key` for QR
// import tokens). The source ships publicly, so every install shared the
// same forgeable key — anyone who read the repo could mint valid customer
// sessions or QR import tokens offline.
//
// Replacement: a per-installation RANDOM secret, generated once, persisted
// under <userData>/secrets.json with 0600-style restrictive access (best
// effort per platform). Boot never fails when the file is unreadable — the
// secret simply regenerates (worst case: previously minted offline tokens
// stop verifying until re-import, the same behaviour as a secret rotation).
//
// When NEXTAUTH_SECRET IS set it always wins (parity with the cloud).

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

let cachedSecret = null

function secretsFilePath() {
  try {
    const electron = require('electron')
    const ud = (electron && electron.app && typeof electron.app.getPath === 'function')
      ? electron.app.getPath('userData')
      : (global.__blastiUserData || require('os').homedir() + '/.blasti')
    return path.join(ud, 'secrets.json')
  } catch {
    try { return path.join(require('os').tmpdir(), 'blasti-secrets.json') } catch { return '/tmp/blasti-secrets.json' }
  }
}

function loadOrCreateInstallSecret() {
  if (cachedSecret) return cachedSecret
  const file = secretsFilePath()
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (raw && typeof raw.installSecret === 'string' && raw.installSecret.length >= 32) {
      cachedSecret = raw.installSecret
      return cachedSecret
    }
  } catch { /* first boot or unreadable — generate below */ }
  const secret = crypto.randomBytes(48).toString('hex')
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ installSecret: secret, createdAt: new Date().toISOString() }), { mode: 0o600 })
  } catch { /* persist best-effort — in-memory value still works this run */ }
  cachedSecret = secret
  return cachedSecret
}

/**
 * The effective secret for offline token verification / minting:
 * the environment secret when provisioned, otherwise the per-installation
 * random secret. NEVER a hardcoded constant again.
 */
function effectiveJwtSecret() {
  return process.env.NEXTAUTH_SECRET || loadOrCreateInstallSecret()
}

module.exports = { effectiveJwtSecret, loadOrCreateInstallSecret }
