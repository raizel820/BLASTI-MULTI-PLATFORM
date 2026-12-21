import { Hono } from 'hono'
import { db } from '@blasti/db'
import { requireAuth, requireResourceOwnership, requireAgencyAccess, requireAdmin, authErrorResponse } from '../lib/auth'
import { validateBody, createReviewSchema, replyToReviewSchema } from '../lib/validations'
import { emitNotificationEvent } from '../lib/realtime-emit'
import { reviewReplyCopy } from '../lib/notification-copy'
import { recordSyncChangeNow } from '../lib/sync-helpers'
import { z } from 'zod'

const app = new Hono()

const createReviewBodySchema = createReviewSchema.extend({
  agencyId: z.string().min(1, 'Agency ID is required'),
  reservationId: z.string().optional(),
  // Task 83 — optional branch scoping: when present the review counts for
  // THIS branch only (branch rating/comment section). Null/omitted = the
  // legacy agency-wide review.
  branchId: z.string().optional(),
})

// POST /reviews — Create a new review
app.post('/', async (c) => {
  try {
    const user = await requireAuth(c)
    const body = await c.req.json()
    const validation = validateBody(createReviewBodySchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { agencyId, rating, comment, reservationId, branchId } = validation.data
    const userId = user.id

    if (user.role !== 'CUSTOMER') return c.json({ error: 'Only customers can submit reviews' }, 403)

    const agency = await db.agency.findUnique({ where: { id: agencyId } })
    if (!agency) return c.json({ error: 'Agency not found' }, 404)

    // Task 83 — branch-scoped review validation: the branch must exist AND
    // belong to the reviewed agency.
    if (branchId) {
      const branch = await db.branch.findUnique({ where: { id: branchId } })
      if (!branch) return c.json({ error: 'Branch not found' }, 404)
      if (branch.agencyId !== agencyId) return c.json({ error: 'Branch does not belong to this agency' }, 400)
    }

    if (reservationId) {
      const reservation = await db.reservation.findUnique({ where: { id: reservationId } })
      if (!reservation) return c.json({ error: 'Reservation not found' }, 404)
      if (reservation.userId !== userId) return c.json({ error: 'You can only review your own reservations' }, 403)
      if (reservation.agencyId !== agencyId) return c.json({ error: 'Reservation does not belong to this agency' }, 400)

      const existingReview = await db.review.findUnique({ where: { reservationId } })
      if (existingReview) return c.json({ error: 'This reservation has already been reviewed' }, 400)
    }

    const review = await db.review.create({
      data: { rating, comment: comment?.trim() || null, userId, agencyId, branchId: branchId || null, reservationId: reservationId || null },
      include: { user: { select: { id: true, fullName: true, avatarUrl: true } } },
    })

    if (reservationId) {
      await db.reservation.update({ where: { id: reservationId }, data: { rating } })
      try {
        await db.$executeRaw`UPDATE "Reservation" SET "ratedAt" = NOW() WHERE "id" = ${reservationId}`
        if (comment?.trim()) {
          await db.$executeRaw`UPDATE "Reservation" SET "feedback" = ${comment.trim()} WHERE "id" = ${reservationId}`
        }
        // Spec Part O: $executeRaw writes are invisible to the auto-tracking
        // extension — compensate with an explicit capture so the rating/feed
        // fields reach offline desktops.
        await recordSyncChangeNow({ agencyId, model: 'Reservation', recordId: reservationId, operation: 'update' })
      } catch {
        console.warn('[REVIEWS POST] Could not set feedback/ratedAt, columns may not exist')
      }
    }

    return c.json({ success: true, review }, 201)
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /reviews — Get reviews for an agency (public endpoint)
app.get('/', async (c) => {
  try {
    const agencyId = c.req.query('agencyId')
    if (!agencyId) return c.json({ error: 'agencyId query parameter is required' }, 400)
    // Task 83 — optional branch scoping: ?branchId=<id> narrows everything
    // (list + count + average) to that branch's own rating/comment section.
    const branchId = c.req.query('branchId') || null

    const page = Math.max(1, parseInt(c.req.query('page') || '1', 10))
    const limit = Math.min(50, Math.max(1, parseInt(c.req.query('limit') || '20', 10)))
    const skip = (page - 1) * limit

    const agency = await db.agency.findUnique({ where: { id: agencyId } })
    if (!agency) return c.json({ error: 'Agency not found' }, 404)

    const reviewWhere: Record<string, unknown> = branchId ? { agencyId, branchId } : { agencyId }

    const [reviews, total] = await Promise.all([
      db.review.findMany({
        where: reviewWhere,
        include: { user: { select: { id: true, fullName: true, avatarUrl: true } } },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      db.review.count({ where: reviewWhere }),
    ])

    const ratingStats = await db.review.aggregate({ where: reviewWhere, _avg: { rating: true }, _count: { rating: true } })
    const averageRating = ratingStats._avg.rating ? Math.round(ratingStats._avg.rating * 10) / 10 : 0

    return c.json({ success: true, reviews, averageRating, totalCount: total, page, limit, totalPages: Math.ceil(total / limit) })
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    console.error('Get reviews error:', message)
    return c.json({ error: 'Failed to fetch reviews' }, 500)
  }
})

// PATCH /reviews/:id — Update a review
app.patch('/:id', async (c) => {
  try {
    const id = c.req.param('id')
    const body = await c.req.json()
    const validation = validateBody(createReviewSchema.partial(), body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { rating, comment } = validation.data

    const review = await db.review.findUnique({ where: { id } })
    if (!review) return c.json({ error: 'Review not found' }, 404)

    await requireResourceOwnership(c, review.userId)

    const updateData: Record<string, unknown> = {}
    if (rating !== undefined) updateData.rating = rating
    if (comment !== undefined) updateData.comment = comment?.trim() || null

    const updated = await db.review.update({
      where: { id },
      data: updateData,
      include: { user: { select: { id: true, fullName: true, avatarUrl: true } } },
    })

    if (review.reservationId) {
      if (rating !== undefined) {
        await db.reservation.update({ where: { id: review.reservationId }, data: { rating } })
      }
      if (comment !== undefined) {
        try {
          await db.$executeRaw`UPDATE "Reservation" SET "feedback" = ${comment?.trim() || null} WHERE "id" = ${review.reservationId}`
          // Spec Part O: raw-SQL compensation capture.
          await recordSyncChangeNow({ agencyId: review.agencyId, model: 'Reservation', recordId: review.reservationId, operation: 'update' })
        } catch {
          console.warn('[REVIEWS PATCH] Could not set feedback, column may not exist')
        }
      }
    }

    return c.json({ success: true, review: updated })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// DELETE /reviews/:id — Delete a review
app.delete('/:id', async (c) => {
  try {
    const id = c.req.param('id')

    const review = await db.review.findUnique({ where: { id } })
    if (!review) return c.json({ error: 'Review not found' }, 404)

    try { await requireResourceOwnership(c, review.userId) } catch { await requireAdmin(c) }

    await db.review.delete({ where: { id } })

    return c.json({ success: true })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /reviews/:id/reply — Reply to a review
app.post('/:id/reply', async (c) => {
  try {
    const id = c.req.param('id')
    const body = await c.req.json()
    const replyBodySchema = replyToReviewSchema.extend({ agencyId: z.string().min(1, 'Agency ID is required') })
    const validation = validateBody(replyBodySchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { agencyId, reply } = validation.data

    await requireAgencyAccess(c, agencyId)

    const review = await db.review.findUnique({ where: { id } })
    if (!review) return c.json({ error: 'Review not found' }, 404)

    if (review.agencyId !== agencyId) return c.json({ error: 'Only the reviewed agency can reply' }, 403)

    const updated = await db.review.update({
      where: { id },
      data: { replyText: reply.trim(), repliedAt: new Date() },
      include: { user: { select: { id: true, fullName: true, avatarUrl: true } } },
    })

    if (updated.user?.id) {
      // 0.7.14 — trilingual realtime payload (ar|fr|en).
      const replyCopy = reviewReplyCopy()
      emitNotificationEvent('notification:new', updated.user.id, { type: 'REVIEW_REPLY', title: replyCopy.title, message: replyCopy.message, reviewId: id })
    }

    return c.json({ success: true, review: updated })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

export const reviewRoutes = app
