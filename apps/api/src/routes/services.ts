import { Hono } from 'hono'
import { db } from '@blasti/db'
import { requireAgencyAccess, authErrorResponse } from '../lib/auth'
import { createServiceSchema, validateBody } from '../lib/validations'
import { enqueueEntityNameTranslations } from '../lib/translation-agent'

const app = new Hono()

// GET /services — List services for an agency
app.get('/', async (c) => {
  try {
    const agencyId = c.req.query('agencyId')
    if (!agencyId) return c.json({ success: false, error: 'agencyId is required' }, 400)

    const services = await db.service.findMany({
      where: { agencyId, isActive: true },
      orderBy: { name: 'asc' },
    })

    return c.json({ success: true, services })
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Internal server error'
    return c.json({ success: false, error: message }, 500)
  }
})

// POST /services — Create a service
app.post('/', async (c) => {
  try {
    const body = await c.req.json()
    const { agencyId, name, nameFr, nameAr, prefix } = body

    if (!agencyId) return c.json({ success: false, error: 'agencyId is required' }, 400)

    await requireAgencyAccess(c, agencyId)

    const validation = validateBody(createServiceSchema, { name, nameFr, nameAr, prefix })
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const agency = await db.agency.findUnique({ where: { id: agencyId } })
    if (!agency) return c.json({ success: false, error: 'Agency not found' }, 404)

    // 0.6.163 — PLAN LIMIT (legacy-route bypass closure): this route created
    // services with NO plan check while the canonical agency.ts
    // POST /api/agency/services enforces maxServices — an agency could grow
    // its catalog without limits through the old endpoint. Same contract as
    // checkPlanLimit: linked plan row → FREE catalog fallback → fail-open;
    // -1/null = unlimited.
    {
      let planRow = agency.subscriptionPlanId
        ? await db.subscriptionPlan.findUnique({ where: { id: agency.subscriptionPlanId } })
        : null
      if (!planRow) planRow = await db.subscriptionPlan.findFirst({ where: { name: 'FREE' } })
      if (planRow && planRow.maxServices !== null && planRow.maxServices !== undefined && planRow.maxServices !== -1) {
        const current = await db.service.count({ where: { agencyId, isActive: true } })
        if (current >= planRow.maxServices) {
          return c.json(
            {
              success: false,
              error: `Your ${planRow.displayName} plan allows up to ${planRow.maxServices} services. Upgrade your subscription to add more.`,
              code: 'PLAN_LIMIT_REACHED',
              limit: planRow.maxServices,
              current,
            },
            403,
          )
        }
      }
    }

    const service = await db.service.create({
      data: {
        agencyId,
        name: validation.data.name,
        nameFr: validation.data.nameFr || null,
        nameAr: validation.data.nameAr || null,
        prefix: prefix || validation.data.name.charAt(0).toUpperCase(),
      },
    })

    // 0.7.00 (audit A8) — translation coverage for services created through
    // the legacy route (the canonical agency.ts POST /services got the same
    // treatment). Dictionary-first; never blocks or fails the create.
    void enqueueEntityNameTranslations({
      refType: 'service',
      refId: service.id,
      name: service.name,
      nameAr: service.nameAr,
      nameFr: service.nameFr,
      contentLanguage: (body as { contentLanguage?: string }).contentLanguage,
    })

    return c.json({ success: true, service }, 201)
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// DELETE /services/:id — Soft delete a service
app.delete('/:id', async (c) => {
  try {
    const id = c.req.param('id')

    const service = await db.service.findUnique({ where: { id } })
    if (!service) return c.json({ success: false, error: 'Service not found' }, 404)

    await requireAgencyAccess(c, service.agencyId)

    const updatedService = await db.service.update({ where: { id }, data: { isActive: false } })

    return c.json({ success: true, service: updatedService })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

export const serviceRoutes = app
