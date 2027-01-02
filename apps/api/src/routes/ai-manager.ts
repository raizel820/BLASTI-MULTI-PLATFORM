import { Hono } from 'hono'
import { requireRole, authErrorResponse } from '../lib/auth'
import { db } from '@blasti/db'
import { encrypt } from '../lib/encryption'
import {
  AI_PROVIDERS,
  AI_PROVIDER_IDS,
  KNOWN_AI_SERVICES,
  ensureAiServicesSeeded,
  getAiServiceRuntime,
  aiChatForService,
  listProviderModels,
  testAiKeyMaterial,
  testStoredAiKey,
  refreshStoredKeyModels,
  maskApiKey,
  decryptKeySafe,
  parseDiscoveredModels,
  parseDiscoveredModelEntries,
  parseKeyExtra,
  validateProviderCredentials,
  isAiProviderId,
  aiImageForService,
  type AiProviderId,
} from '../lib/ai-manager'

/**
 * BLASTI AI Services Manager API (0.6.152) — SUPER_ADMIN console behind the
 * "AI Services Manager" admin page. ONE surface for:
 *
 *   1. AI API KEYS  — register/test keys from ZAI GLM, Google Gemini, Claude,
 *      DeepSeek, ChatGPT and Cloudflare Workers AI; discover the models each
 *      key is allowed to use; select the model the key uses.
 *   2. AI SERVICES  — every platform service that consumes AI (translation
 *      agent, category creation, …): bind a default (key + model) and a
 *      fallback (key + model), probe the live chain.
 *
 *   GET    /api/admin/ai-manager/overview            → providers meta + counts
 *   GET    /api/admin/ai-manager/keys                → registered keys (masked)
 *   POST   /api/admin/ai-manager/keys                → register a key
 *   PATCH  /api/admin/ai-manager/keys/:id            → edit label/key/extra/base/model/active
 *   DELETE /api/admin/ai-manager/keys/:id            → remove + unbind services
 *   POST   /api/admin/ai-manager/keys/:id/test       → live test + refresh models
 *   POST   /api/admin/ai-manager/keys/:id/models     → re-run model discovery
 *   POST   /api/admin/ai-manager/test                → test UNSAVED key material
 *   POST   /api/admin/ai-manager/models              → discover models for UNSAVED key
 *   GET    /api/admin/ai-manager/legacy-keys         → translation-agent legacy rows (0.6.153)
 *   POST   /api/admin/ai-manager/legacy-keys/:id/import → import into registry + delete legacy (0.6.153)
 *   GET    /api/admin/ai-manager/services            → registry + config + resolved keys
 *   PATCH  /api/admin/ai-manager/services/:serviceKey→ default/fallback binding + enabled
 *   POST   /api/admin/ai-manager/services/:serviceKey/test → live chain probe
 *
 * 0.6.156 — PROVIDER-SPECIFIC CREDENTIALS: the overview ships each provider's
 * credentialFields (Cloudflare needs the API token AND the Account ID); the
 * extra fields ride in the `extra` body object (validated, AES-encrypted into
 * extraEncrypted) and non-secret extra values (accountId) are echoed back.
 */

const app = new Hono()

// Boot consumers (index.ts) import the seeding helper through this module —
// same pattern as the translation-agent route's scheduler re-export.
export { ensureAiServicesSeeded }

app.use('*', async (c, next) => {
  try {
    await requireRole(c, 'SUPER_ADMIN')
    await next()
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as 401 | 403)
  }
})

// ─── Overview ────────────────────────────────────────────────────────────────

app.get('/overview', async (c) => {
  try {
    await ensureAiServicesSeeded()
    const [keys, services] = await Promise.all([
      db.aiApiKey.findMany({ select: { provider: true, isActive: true, lastTestOk: true } }),
      db.aiService.findMany({ select: { serviceKey: true, enabled: true, defaultKeyId: true } }),
    ])
    const perProvider = AI_PROVIDER_IDS.map((id) => ({
      id,
      label: AI_PROVIDERS[id].defaultBase,
      kind: AI_PROVIDERS[id].kind,
      defaultBase: AI_PROVIDERS[id].defaultBase,
      keyHint: AI_PROVIDERS[id].keyHint,
      // 0.6.156 — provider-specific credential fields (Cloudflare: API token
      // + Account ID). Secret fields render as password inputs; non-secret
      // fields (accountId) are echoed back on keys.
      credentialFields: AI_PROVIDERS[id].credentialFields,
      staticModels: AI_PROVIDERS[id].staticModels,
      keys: keys.filter((k) => k.provider === id).length,
      activeKeys: keys.filter((k) => k.provider === id && k.isActive).length,
    }))
    return c.json({
      success: true,
      data: {
        providers: perProvider,
        totals: {
          keys: keys.length,
          activeKeys: keys.filter((k) => k.isActive).length,
          services: services.length,
          configuredServices: services.filter((s) => Boolean(s.defaultKeyId)).length,
          healthyKeys: keys.filter((k) => k.isActive && k.lastTestOk === true).length,
        },
      },
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: (error as Error)?.message || err.error }, 500)
  }
})

// ─── Registered keys ─────────────────────────────────────────────────────────

function keyView(key: {
  id: string
  label: string
  provider: string
  apiKeyEncrypted: string
  extraEncrypted?: string | null
  baseUrl: string | null
  model: string | null
  discoveredModels: string | null
  isActive: boolean
  lastTestAt: Date | null
  lastTestOk: boolean | null
  lastTestMessage: string | null
  updatedAt: Date
}) {
  const provider = key.provider as AiProviderId
  const stored = parseKeyExtra(key.extraEncrypted)
  // 0.6.156 — echo ONLY non-secret extra credential fields (Cloudflare
  // accountId); secret extras stay masked forever.
  const extraPublic: Record<string, string> = {}
  if (isAiProviderId(provider)) {
    for (const field of AI_PROVIDERS[provider].credentialFields) {
      if (field.id === 'apiKey' || !stored[field.id]) continue
      extraPublic[field.id] = field.secret ? maskApiKey(stored[field.id]) : stored[field.id]
    }
  }
  return {
    id: key.id,
    label: key.label,
    provider: key.provider,
    maskedKey: maskApiKey(decryptKeySafe(key.apiKeyEncrypted)),
    extra: extraPublic,
    baseUrl: key.baseUrl,
    model: key.model,
    // 0.6.156 — specialty-tagged entries; `models` stays the plain id list
    // for compact rendering.
    models: parseDiscoveredModels(key.discoveredModels),
    modelEntries: parseDiscoveredModelEntries(key.discoveredModels),
    isActive: key.isActive,
    lastTestAt: key.lastTestAt,
    lastTestOk: key.lastTestOk,
    lastTestMessage: key.lastTestMessage,
    updatedAt: key.updatedAt,
  }
}

app.get('/keys', async (c) => {
  try {
    const keys = await db.aiApiKey.findMany({ orderBy: [{ provider: 'asc' }, { updatedAt: 'desc' }] })
    return c.json({ success: true, data: { keys: keys.map(keyView) } })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'failed to list keys' }, 500)
  }
})

app.post('/keys', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}))
    const provider = String(body.provider || '')
    if (!isAiProviderId(provider)) {
      return c.json({ success: false, error: `provider must be one of: ${AI_PROVIDER_IDS.join(', ')}` }, 400)
    }
    const apiKey = String(body.apiKey || '').trim()
    if (!apiKey) return c.json({ success: false, error: 'apiKey is required' }, 400)
    // 0.6.156 — provider-specific extra credentials (Cloudflare Account ID…).
    // Legacy embedded shapes ("ACCOUNT_ID:TOKEN" key, account-scoped base)
    // satisfy the requirement without a dedicated field value.
    const creds = validateProviderCredentials(provider, body.extra, { apiKey, baseUrl: String(body.baseUrl || '') })
    if (!creds.ok) return c.json({ success: false, error: creds.error }, 400)
    const label = String(body.label || '').trim() || `${provider} key`
    const baseUrl = String(body.baseUrl || '').trim() || null
    const model = String(body.model || '').trim() || null
    const rawModelList = Array.isArray(body.modelEntries) ? body.modelEntries : Array.isArray(body.models) ? body.models : null
    const discovered = rawModelList
      ? rawModelList
          .map((m: unknown) => {
            if (typeof m === 'string' && m.trim()) return m.trim()
            if (m && typeof m === 'object' && typeof (m as { id?: unknown }).id === 'string' && (m as { id: string }).id.trim()) {
              const s = (m as { specialty?: unknown }).specialty
              const specialty =
                s === 'llm' || s === 'image' || s === 'embedding' || s === 'audio' || s === 'video' || s === 'other'
                  ? s
                  : 'llm'
              return { id: (m as { id: string }).id.trim(), specialty }
            }
            return null
          })
          .filter((m: unknown) => m !== null)
      : null
    const key = await db.aiApiKey.create({
      data: {
        label: label.slice(0, 120),
        provider,
        apiKeyEncrypted: encrypt(apiKey),
        extraEncrypted: Object.keys(creds.values).length > 0 ? encrypt(JSON.stringify(creds.values)) : null,
        baseUrl,
        model,
        discoveredModels: discovered ? JSON.stringify(discovered) : null,
        isActive: body.isActive === undefined ? true : Boolean(body.isActive),
      },
    })
    return c.json({ success: true, data: { key: keyView(key) } })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'failed to create key' }, 500)
  }
})

app.patch('/keys/:id', async (c) => {
  try {
    const id = c.req.param('id')
    const existing = await db.aiApiKey.findUnique({ where: { id } })
    if (!existing) return c.json({ success: false, error: 'key not found' }, 404)
    const body = await c.req.json().catch(() => ({}))
    const provider0 = existing.provider as AiProviderId
    const data: Record<string, unknown> = {}
    if (body.label !== undefined) {
      const label = String(body.label || '').trim()
      if (!label) return c.json({ success: false, error: 'label cannot be empty' }, 400)
      data.label = label.slice(0, 120)
    }
    if (body.apiKey !== undefined) {
      const apiKey = String(body.apiKey || '').trim()
      if (!apiKey) return c.json({ success: false, error: 'apiKey cannot be empty' }, 400)
      // Rotated material invalidates the previous discovery — clear it so the
      // manager UI re-runs discovery against the NEW key.
      data.apiKeyEncrypted = encrypt(apiKey)
      data.discoveredModels = null
      data.lastTestAt = null
      data.lastTestOk = null
      data.lastTestMessage = null
    }
    if (body.baseUrl !== undefined) data.baseUrl = String(body.baseUrl || '').trim() || null
    if (body.model !== undefined) data.model = String(body.model || '').trim() || null
    if (body.isActive !== undefined) data.isActive = Boolean(body.isActive)
    // 0.6.156 — extra credential fields: `extra` present → revalidate +
    // re-encrypt; null/'' values clear a field, unknown fields are dropped.
    // Legacy embedded Cloudflare shapes keep passing validation (context =
    // the STORED key material when no new key is submitted in this PATCH).
    if (body.extra !== undefined) {
      const creds = validateProviderCredentials(provider0, body.extra, {
        apiKey: body.apiKey !== undefined ? String(body.apiKey || '') : decryptKeySafe(existing.apiKeyEncrypted),
        baseUrl: body.baseUrl !== undefined ? String(body.baseUrl || '') : existing.baseUrl,
      })
      if (!creds.ok) return c.json({ success: false, error: creds.error }, 400)
      data.extraEncrypted = Object.keys(creds.values).length > 0 ? encrypt(JSON.stringify(creds.values)) : null
    }
    const key = await db.aiApiKey.update({ where: { id }, data })
    return c.json({ success: true, data: { key: keyView(key) } })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'failed to update key' }, 500)
  }
})

app.delete('/keys/:id', async (c) => {
  try {
    const id = c.req.param('id')
    const existing = await db.aiApiKey.findUnique({ where: { id } })
    if (!existing) return c.json({ success: false, error: 'key not found' }, 404)
    // Unbind first — services must never point at a ghost key.
    await db.aiService.updateMany({ where: { defaultKeyId: id }, data: { defaultKeyId: null, defaultModel: null } })
    await db.aiService.updateMany({ where: { fallbackKeyId: id }, data: { fallbackKeyId: null, fallbackModel: null } })
    await db.aiApiKey.delete({ where: { id } })
    return c.json({ success: true, data: { deleted: id } })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'failed to delete key' }, 500)
  }
})

app.post('/keys/:id/test', async (c) => {
  try {
    const id = c.req.param('id')
    const body = await c.req.json().catch(() => ({}))
    const result = await testStoredAiKey(id, typeof body?.model === 'string' ? body.model : undefined)
    return c.json({ success: true, data: result })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'test failed' }, 500)
  }
})

app.post('/keys/:id/models', async (c) => {
  try {
    const discovery = await refreshStoredKeyModels(c.req.param('id'))
    return c.json({ success: true, data: discovery })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'model discovery failed' }, 500)
  }
})

// ─── Unsaved key material (Add-key flow: test + discover BEFORE saving) ──────

app.post('/test', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}))
    const provider = String(body.provider || '')
    if (!isAiProviderId(provider)) return c.json({ success: false, error: 'invalid provider' }, 400)
    const apiKey = String(body.apiKey || '').trim()
    if (!apiKey) return c.json({ success: false, error: 'apiKey is required' }, 400)
    // 0.6.156 — extra credentials travel with the test (Cloudflare Account
    // ID); legacy embedded shapes satisfy the requirement without the field.
    const creds = validateProviderCredentials(provider as AiProviderId, body.extra, {
      apiKey,
      baseUrl: String(body.baseUrl || ''),
    })
    if (!creds.ok) return c.json({ success: false, error: creds.error }, 400)
    const result = await testAiKeyMaterial({
      provider: provider as AiProviderId,
      apiKey,
      extra: creds.values,
      baseUrl: String(body.baseUrl || '').trim() || null,
      model: String(body.model || '').trim() || null,
    })
    return c.json({ success: true, data: result })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'test failed' }, 500)
  }
})

app.post('/models', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}))
    const provider = String(body.provider || '')
    if (!isAiProviderId(provider)) return c.json({ success: false, error: 'invalid provider' }, 400)
    const apiKey = String(body.apiKey || '').trim()
    if (!apiKey) return c.json({ success: false, error: 'apiKey is required' }, 400)
    const creds = validateProviderCredentials(provider as AiProviderId, body.extra, {
      apiKey,
      baseUrl: String(body.baseUrl || ''),
    })
    if (!creds.ok) return c.json({ success: false, error: creds.error }, 400)
    const discovery = await listProviderModels(provider as AiProviderId, apiKey, String(body.baseUrl || '').trim() || null, creds.values)
    return c.json({ success: true, data: discovery })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'model discovery failed' }, 500)
  }
})

// ─── Legacy translation-agent keys (0.6.153 unification) ────────────────────
//
// The translation-agent page used to manage its OWN key rows
// (TranslationApiKey: 'zai' bundled-SDK or 'openai-compatible' endpoints).
// Those inputs were moved to THIS manager: every legacy row can be imported
// into the unified AiApiKey registry (encrypted), after which the legacy row
// is DELETED — a true move, not a copy. The first imported key is auto-bound
// as the translation-agent service default when that service has no binding
// yet, so the agent never loses its key mid-migration.

/** Map a legacy translation-agent key row onto a unified registry provider. */
function mapLegacyProvider(provider: string, baseUrl: string | null): AiProviderId {
  const base = String(baseUrl || '').toLowerCase()
  if (provider === 'zai') return 'ZAI'
  if (/z\.ai|bigmodel\.cn/.test(base)) return 'ZAI'
  if (/deepseek/.test(base)) return 'DEEPSEEK'
  if (/anthropic/.test(base)) return 'CLAUDE'
  if (/generativelanguage|googleapis/.test(base)) return 'GEMINI'
  // Plain https://api.openai.com or any other OpenAI-shaped gateway.
  return 'OPENAI'
}

app.get('/legacy-keys', async (c) => {
  try {
    const rows = await db.translationApiKey.findMany({ orderBy: { updatedAt: 'desc' } })
    return c.json({
      success: true,
      data: {
        keys: rows.map((row) => ({
          id: row.id,
          label: row.label,
          provider: row.provider,
          baseUrl: row.baseUrl,
          model: row.model,
          mappedProvider: mapLegacyProvider(row.provider, row.baseUrl),
          maskedKey: maskApiKey(row.apiKey),
          isActive: row.isActive,
          lastTestAt: row.lastTestAt,
          lastTestOk: row.lastTestOk,
          lastTestMessage: row.lastTestMessage,
          updatedAt: row.updatedAt,
        })),
      },
    })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'failed to list legacy keys' }, 500)
  }
})

app.post('/legacy-keys/:id/import', async (c) => {
  try {
    const row = await db.translationApiKey.findUnique({ where: { id: c.req.param('id') } })
    if (!row) return c.json({ success: false, error: 'legacy key not found' }, 404)
    const provider = mapLegacyProvider(row.provider, row.baseUrl)
    const created = await db.aiApiKey.create({
      data: {
        label: `${row.label} (legacy import)`.slice(0, 120),
        provider,
        apiKeyEncrypted: encrypt(row.apiKey),
        baseUrl: row.baseUrl,
        model: row.model || null,
        isActive: row.isActive,
        lastTestAt: row.lastTestAt,
        lastTestOk: row.lastTestOk,
        lastTestMessage: row.lastTestMessage ? 'imported — ' + row.lastTestMessage.slice(0, 380) : null,
      },
    })
    // Auto-bind the translation-agent service when it has no default yet, so
    // deleting the legacy row never strands the agent without a key.
    const service = await db.aiService.findUnique({ where: { serviceKey: 'translation-agent' } })
    if (service && !service.defaultKeyId && created.isActive) {
      await db.aiService.update({
        where: { serviceKey: 'translation-agent' },
        data: { defaultKeyId: created.id, defaultModel: created.model },
      })
    }
    await db.translationApiKey.delete({ where: { id: row.id } })
    return c.json({ success: true, data: { key: keyView(created), autoBound: Boolean(service && !service.defaultKeyId && created.isActive) } })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'failed to import legacy key' }, 500)
  }
})

// ─── Services (registry + bindings) ──────────────────────────────────────────

app.get('/services', async (c) => {
  try {
    await ensureAiServicesSeeded()
    const [rows, keys] = await Promise.all([
      db.aiService.findMany({ orderBy: { serviceKey: 'asc' } }),
      db.aiApiKey.findMany({ where: { isActive: true }, orderBy: { updatedAt: 'desc' } }),
    ])
    const keyById = new Map(keys.map((k) => [k.id, k]))
    const services = KNOWN_AI_SERVICES.map((meta) => {
      const row = rows.find((r) => r.serviceKey === meta.serviceKey)
      const bindKey = (keyId: string | null | undefined) => {
        const k = keyId ? keyById.get(keyId) : undefined
        if (!k) return null
        const entries = parseDiscoveredModelEntries(k.discoveredModels)
        return {
          id: k.id,
          label: k.label,
          provider: k.provider,
          model: k.model,
          // 0.6.156 — specialty-tagged entries with the static LLM fallback.
          modelEntries: entries.length
            ? entries
            : (AI_PROVIDERS[k.provider as AiProviderId]?.staticModels ?? []).map((id) => ({ id, specialty: 'llm' as const })),
          models: parseDiscoveredModels(k.discoveredModels).length
            ? parseDiscoveredModels(k.discoveredModels)
            : (AI_PROVIDERS[k.provider as AiProviderId]?.staticModels ?? []),
        }
      }
      return {
        serviceKey: meta.serviceKey,
        name: meta.name,
        description: meta.description,
        // 0.6.158 — execution kind (chat | image); the UI badges image
        // services and the test probe branches on it.
        kind: meta.kind ?? 'chat',
        enabled: row?.enabled ?? true,
        defaultKeyId: row?.defaultKeyId ?? null,
        defaultModel: row?.defaultModel ?? null,
        defaultKey: bindKey(row?.defaultKeyId),
        fallbackKeyId: row?.fallbackKeyId ?? null,
        fallbackModel: row?.fallbackModel ?? null,
        fallbackKey: bindKey(row?.fallbackKeyId),
        lastUsedAt: row?.lastUsedAt ?? null,
        lastResultOk: row?.lastResultOk ?? null,
        lastResultMessage: row?.lastResultMessage ?? null,
      }
    })
    return c.json({
      success: true,
      data: {
        services,
        keys: keys.map((k) => ({
          id: k.id,
          label: k.label,
          provider: k.provider,
          model: k.model,
          modelEntries: parseDiscoveredModelEntries(k.discoveredModels).length
            ? parseDiscoveredModelEntries(k.discoveredModels)
            : (AI_PROVIDERS[k.provider as AiProviderId]?.staticModels ?? []).map((id) => ({ id, specialty: 'llm' as const })),
          models: parseDiscoveredModels(k.discoveredModels).length
            ? parseDiscoveredModels(k.discoveredModels)
            : (AI_PROVIDERS[k.provider as AiProviderId]?.staticModels ?? []),
        })),
      },
    })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'failed to load services' }, 500)
  }
})

app.patch('/services/:serviceKey', async (c) => {
  try {
    const serviceKey = c.req.param('serviceKey')
    if (!KNOWN_AI_SERVICES.some((s) => s.serviceKey === serviceKey)) {
      return c.json({ success: false, error: 'unknown service' }, 404)
    }
    const body = await c.req.json().catch(() => ({}))
    const data: Record<string, unknown> = {}
    if (body.enabled !== undefined) data.enabled = Boolean(body.enabled)
    for (const [idField, modelField] of [
      ['defaultKeyId', 'defaultModel'],
      ['fallbackKeyId', 'fallbackModel'],
    ] as const) {
      if (body[idField] !== undefined) {
        const keyId = String(body[idField] || '').trim() || null
        if (keyId) {
          const key = await db.aiApiKey.findUnique({ where: { id: keyId } })
          if (!key) return c.json({ success: false, error: `${idField} does not reference a registered key` }, 400)
          if (!key.isActive) return c.json({ success: false, error: `${idField} references an INACTIVE key` }, 400)
        }
        data[idField] = keyId
        // Changing the key invalidates the stored model unless the request
        // also carries an explicit model for this slot.
        if (body[modelField] === undefined) data[modelField] = null
      }
      if (body[modelField] !== undefined) {
        data[modelField] = String(body[modelField] || '').trim() || null
      }
    }
    const row = await db.aiService.upsert({
      where: { serviceKey },
      create: { serviceKey, ...data },
      update: data,
    })
    const runtime = await getAiServiceRuntime(serviceKey)
    return c.json({
      success: true,
      data: {
        service: row,
        configured: runtime.configured,
        defaultModel: runtime.default?.model ?? null,
        fallbackModel: runtime.fallback?.model ?? null,
      },
    })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'failed to update service' }, 500)
  }
})

app.post('/services/:serviceKey/test', async (c) => {
  try {
    const serviceKey = c.req.param('serviceKey')
    const meta = KNOWN_AI_SERVICES.find((s) => s.serviceKey === serviceKey)
    if (!meta) {
      return c.json({ success: false, error: 'unknown service' }, 404)
    }
    // 0.6.158 — image services probe through the IMAGE chain (a chat probe
    // against an image key would always fail).
    if (meta.kind === 'image') {
      const result = await aiImageForService(serviceKey, {
        prompt: 'simple flat vector illustration of a green circle on white background, minimal, no text',
        size: '1024x1024',
        timeoutMs: 120_000,
      })
      if (!result.configured) {
        return c.json({ success: false, error: 'service has no configured key — bind a default key first' }, 400)
      }
      // Don't ship the b64 payload back — the outcome + metadata are enough.
      const { b64: _b64, ...resultMeta } = result
      return c.json({ success: true, data: resultMeta })
    }
    const result = await aiChatForService(
      serviceKey,
      [
        { role: 'system', content: 'You are a connectivity probe. Reply with exactly: OK' },
        { role: 'user', content: 'Reply with OK' },
      ],
      { maxTokens: 512, timeoutMs: 30_000 }, // room for thinking-model reasoning
    )
    if (!result.configured) {
      return c.json({ success: false, error: 'service has no configured key — bind a default key first' }, 400)
    }
    return c.json({ success: true, data: result })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'service test failed' }, 500)
  }
})

export default app
