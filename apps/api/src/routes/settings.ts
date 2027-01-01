/**
 * @blasti/api — System Settings Routes
 *
 * Admin-only CRUD for the dynamic configuration system.
 * All routes require SUPER_ADMIN authentication.
 *
 * Routes:
 *   GET    /                    → List all settings (encrypted values masked)
 *   GET    /categories          → List all categories
 *   GET    /category/:category  → Get settings by category
 *   GET    /:key                → Get a specific setting
 *   PUT    /:key                → Create or update a setting
 *   DELETE /:key                → Delete a setting
 *   POST   /bulk                → Bulk update settings
 */

import { Hono } from 'hono'
import { requireAdmin, authErrorResponse } from '../lib/auth'
import {
  getConfig,
  getAllSettingsRaw,
  getSettingRaw,
  getSettingCategories,
  setConfig,
  deleteConfig,
  bulkSetConfig,
  invalidateCache,
} from '../lib/config-manager'
import { classifyChargilyKey } from '../lib/chargily-service'
import { decrypt } from '../lib/encryption'

const app = new Hono()

/**
 * Mask an encrypted value for display.
 * Returns "••••••••" for encrypted values.
 */
function maskValue(value: string, encrypted: boolean): string {
  if (!encrypted) return value
  return '••••••••'
}

/** Safe non-secret key metadata for Chargily slots (prefix/kind/mode/length only). */
function chargilyKeyMetaOf(setting: { key: string; value: string; encrypted: boolean }) {
  if (setting.key !== 'chargily_api_key' && setting.key !== 'chargily_secret_key') return undefined
  try {
    const plain = setting.encrypted ? decrypt(setting.value) : setting.value
    return { ...classifyChargilyKey(plain), decryptOk: true }
  } catch {
    return { prefix: 'decrypt_error', kind: 'invalid' as const, mode: null, length: 0, decryptOk: false }
  }
}

function validateChargilySettingEntry(key: string, value: string): string | null {
  const trimmed = value.trim()
  if (key === 'chargily_mode' && trimmed !== 'sandbox' && trimmed !== 'live') {
    return 'chargily_mode must be "sandbox" or "live"'
  }
  if (key === 'chargily_api_key' || key === 'chargily_secret_key') {
    const meta = classifyChargilyKey(trimmed)
    if (meta.kind === 'empty') return `${key} cannot be empty`
    if (meta.kind === 'masked') return `${key} cannot be a masked placeholder (••••••••)`
    if (meta.kind === 'invalid') return `${key} format is invalid (check for whitespace or wrong key)`
    if (key === 'chargily_secret_key' && meta.kind === 'public') {
      return 'Public key (pk_…) cannot be saved in chargily_secret_key — use the SECRET key (test_sk_… / live_sk_…)'
    }
  }
  return null
}

// ─── GET / — List all settings (encrypted values masked) ──────────────

app.get('/', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const settings = await getAllSettingsRaw()
    return c.json({
      success: true,
      data: settings.map(s => ({
        ...s,
        value: maskValue(s.value, s.encrypted),
      })),
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── GET /categories — List all distinct categories ───────────────────

app.get('/categories', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const categories = await getSettingCategories()
    return c.json({ success: true, data: categories })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── GET /category/:category — Get settings by category ───────────────

app.get('/category/:category', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const category = c.req.param('category')
    const settings = await getAllSettingsRaw()
    const filtered = settings.filter(s => s.category === category)
    return c.json({
      success: true,
      data: filtered.map(s => {
        const keyMeta = chargilyKeyMetaOf(s)
        return {
          ...s,
          value: maskValue(s.value, s.encrypted),
          ...(keyMeta ? { keyMeta } : {}),
        }
      }),
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── GET /:key — Get a specific setting ───────────────────────────────

app.get('/:key', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const key = c.req.param('key')
    const setting = await getSettingRaw(key)
    if (!setting) {
      return c.json({ success: false, error: 'Setting not found' }, 404)
    }
    return c.json({
      success: true,
      data: {
        ...setting,
        value: maskValue(setting.value, setting.encrypted),
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── PUT /:key — Create or update a setting ───────────────────────────

app.put('/:key', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const key = c.req.param('key')
    const body = await c.req.json()

    const { value, encrypted, category, description, valueType } = body

    if (value === undefined || value === null) {
      return c.json({ success: false, error: 'Value is required' }, 400)
    }

    const strVal = String(value)
    const chargilyErr = validateChargilySettingEntry(key, strVal)
    if (chargilyErr) {
      return c.json({ success: false, error: chargilyErr }, 400)
    }

    await setConfig(key, key.startsWith('chargily_') ? strVal.trim() : strVal, {
      encrypted: encrypted === true,
      category: category || 'general',
      description: description || '',
      valueType: valueType || 'string',
    })

    // Return the updated setting (masked)
    const updated = await getSettingRaw(key)
    return c.json({
      success: true,
      data: updated ? { ...updated, value: maskValue(updated.value, updated.encrypted) } : null,
    })
  } catch (error) {
    const err = authErrorResponse(error)
    if (err.status === 401 || err.status === 403) {
      return c.json({ success: false, error: err.error }, err.status as 400)
    }
    console.error('[settings PUT] Error:', error)
    return c.json({ success: false, error: 'Failed to save setting' }, 500)
  }
})

// ─── DELETE /:key — Delete a setting ──────────────────────────────────

app.delete('/:key', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const key = c.req.param('key')
    const deleted = await deleteConfig(key)
    if (!deleted) {
      return c.json({ success: false, error: 'Setting not found' }, 404)
    }
    return c.json({ success: true, message: 'Setting deleted' })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── POST /bulk — Bulk update settings ────────────────────────────────

app.post('/bulk', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const body = await c.req.json()

    if (!Array.isArray(body.settings)) {
      return c.json({ success: false, error: 'settings array is required' }, 400)
    }

    // Validate each entry
    for (const entry of body.settings) {
      if (!entry.key || entry.value === undefined || entry.value === null) {
        return c.json({
          success: false,
          error: `Each setting must have 'key' and 'value' fields. Invalid entry: ${JSON.stringify(entry)}`,
        }, 400)
      }
      const chargilyErr = validateChargilySettingEntry(String(entry.key), String(entry.value))
      if (chargilyErr) {
        return c.json({ success: false, error: chargilyErr }, 400)
      }
    }

    // Cross-field mode check when saving Chargily keys + mode together
    const modeEntry = body.settings.find((e: any) => e.key === 'chargily_mode')
    const secretEntry = body.settings.find((e: any) => e.key === 'chargily_secret_key')
    const effectiveMode = modeEntry ? String(modeEntry.value).trim() : await getConfig('chargily_mode').catch(() => null)
    const effectiveSecret = secretEntry ? String(secretEntry.value).trim() : await getConfig('chargily_secret_key').catch(() => null)
    if (effectiveMode && effectiveSecret) {
      const sm = classifyChargilyKey(effectiveSecret)
      if (sm.kind === 'secret' && sm.mode && sm.mode !== effectiveMode) {
        return c.json({
          success: false,
          error: `Chargily mode mismatch: mode is "${effectiveMode}" but secret key (${sm.prefix}…) belongs to "${sm.mode}". Switch mode to "${sm.mode}" or paste a ${effectiveMode === 'live' ? 'live_sk_…' : 'test_sk_…'} key.`,
        }, 400)
      }
    }

    await bulkSetConfig(body.settings.map((entry: any) => ({
      key: entry.key,
      value: String(entry.key).startsWith('chargily_') ? String(entry.value).trim() : String(entry.value),
      encrypted: entry.encrypted === true,
      category: entry.category,
      description: entry.description,
      valueType: entry.valueType,
    })))

    return c.json({ success: true, message: `${body.settings.length} settings updated` })
  } catch (error) {
    const err = authErrorResponse(error)
    if (err.status === 401 || err.status === 403) {
      return c.json({ success: false, error: err.error }, err.status as 400)
    }
    console.error('[settings POST /bulk] Error:', error)
    return c.json({ success: false, error: 'Failed to bulk update settings' }, 500)
  }
})

export const settingsRoutes = app
