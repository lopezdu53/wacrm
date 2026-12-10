// ============================================================
// GET   /api/v1/deals/{id} — read one deal (scope: deals:read)
// PATCH /api/v1/deals/{id} — move it to another stage and/or mark
//                            it open / won / lost (scope: deals:write)
//
// PATCH body (send only what changes):
//   { "stage_id": "<uuid>" }     or  { "stage": "Cotizado" }  (by name)
//   { "status": "open" | "won" | "lost" }
//   { "value": 1500000, "notes": "…", "title": "…",
//     "expected_close_date": "2026-12-31" | null }
//
// A stage belongs to one pipeline; moving a deal to a stage of a
// different pipeline moves it to that pipeline too. The change bumps
// `updated_at`, so `?updated_since=` pullers (the Odoo sync) see it.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context'
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond'
import { DEAL_SELECT, serializeDeal, resolveStage } from '@/lib/api/v1/deals'

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireApiKey(request, 'deals:read')
    const { id } = await params

    const { data, error } = await ctx.supabase
      .from('deals')
      .select(DEAL_SELECT)
      .eq('account_id', ctx.accountId)
      .eq('id', id)
      .maybeSingle()

    if (error) {
      console.error('[api/v1/deals/:id] read error:', error)
      return fail('internal', 'Failed to read deal', 500)
    }
    if (!data) return fail('not_found', 'Deal not found', 404)

    return ok(serializeDeal(data as Record<string, unknown>))
  } catch (err) {
    return toApiErrorResponse(err)
  }
}

const DEAL_STATUSES = ['open', 'won', 'lost'] as const

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireApiKey(request, 'deals:write')
    const { id } = await params

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return fail('bad_request', 'Request body must be a JSON object', 400)
    }

    const { data: deal, error: readErr } = await ctx.supabase
      .from('deals')
      .select('id, pipeline_id')
      .eq('account_id', ctx.accountId)
      .eq('id', id)
      .maybeSingle()
    if (readErr) {
      console.error('[api/v1/deals/:id] read error:', readErr)
      return fail('internal', 'Failed to read deal', 500)
    }
    if (!deal) return fail('not_found', 'Deal not found', 404)

    const updates: Record<string, unknown> = {}

    const stageRef =
      typeof body.stage_id === 'string' && body.stage_id.trim()
        ? body.stage_id.trim()
        : typeof body.stage === 'string' && body.stage.trim()
          ? body.stage.trim()
          : ''
    if (stageRef) {
      const { data: pipelines, error: pipeErr } = await ctx.supabase
        .from('pipelines')
        .select('id, name, pipeline_stages(id,name,position)')
        .eq('account_id', ctx.accountId)
      if (pipeErr) {
        console.error('[api/v1/deals/:id] pipelines error:', pipeErr)
        return fail('internal', 'Failed to load pipelines', 500)
      }
      const found = resolveStage(
        (pipelines ?? []) as Parameters<typeof resolveStage>[0],
        stageRef,
        (deal.pipeline_id as string | null) ?? null,
      )
      if (!found.ok) return fail('bad_request', found.error, 400)
      updates.stage_id = found.stageId
      updates.pipeline_id = found.pipelineId
    }

    if (body.status !== undefined) {
      if (
        typeof body.status !== 'string' ||
        !(DEAL_STATUSES as readonly string[]).includes(body.status)
      ) {
        return fail('bad_request', "'status' must be open, won or lost", 400)
      }
      updates.status = body.status
    }

    if (body.value !== undefined) {
      const value = Number(body.value)
      if (body.value === null || !Number.isFinite(value) || value < 0) {
        return fail('bad_request', "'value' must be a number ≥ 0", 400)
      }
      updates.value = value
    }

    if (body.title !== undefined) {
      if (typeof body.title !== 'string' || !body.title.trim()) {
        return fail('bad_request', "'title' must be a non-empty string", 400)
      }
      updates.title = body.title.trim()
    }

    if (body.notes !== undefined) {
      if (body.notes !== null && typeof body.notes !== 'string') {
        return fail('bad_request', "'notes' must be a string or null", 400)
      }
      updates.notes = body.notes ? String(body.notes).trim() || null : null
    }

    if (body.expected_close_date !== undefined) {
      const d = body.expected_close_date
      if (d !== null && (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d))) {
        return fail(
          'bad_request',
          "'expected_close_date' must be YYYY-MM-DD or null",
          400,
        )
      }
      updates.expected_close_date = d
    }

    if (Object.keys(updates).length === 0) {
      return fail(
        'bad_request',
        'Nothing to update. Send stage_id / stage, status, value, title, notes or expected_close_date.',
        400,
      )
    }

    const { data, error } = await ctx.supabase
      .from('deals')
      .update(updates)
      .eq('account_id', ctx.accountId)
      .eq('id', id)
      .select(DEAL_SELECT)
      .maybeSingle()
    if (error || !data) {
      console.error('[api/v1/deals/:id] update error:', error)
      return fail('internal', 'Failed to update deal', 500)
    }

    return ok(serializeDeal(data as Record<string, unknown>))
  } catch (err) {
    return toApiErrorResponse(err)
  }
}
