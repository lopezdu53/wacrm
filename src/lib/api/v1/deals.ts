// ============================================================
// Public-API serialization for deals (opportunities) and pipelines.
//
// Read-only surface consumed by external integrations (e.g. the Odoo
// sync module). Deals embed their pipeline, stage, and a thin contact
// summary so a puller can map foreign keys without extra round-trips.
// ============================================================

import { flattenCustomFields } from './contacts'

/** Columns + joins fetched for a deal in the public API. */
export const DEAL_SELECT =
  '*, pipeline:pipelines(id,name), stage:pipeline_stages(id,name,color,position), contact:contacts(id,name,phone,email,company,contact_custom_values(value,custom_fields(field_name)))'

export interface ApiDeal {
  id: string
  title: string
  value: number
  currency: string | null
  status: string | null
  notes: string | null
  /** AI-written summary of what the customer is looking for (migration 044). */
  ai_summary: string | null
  expected_close_date: string | null
  contact_id: string | null
  conversation_id: string | null
  pipeline_id: string | null
  stage_id: string | null
  pipeline: { id: string; name: string } | null
  stage: { id: string; name: string; color: string | null; position: number } | null
  contact: {
    id: string
    name: string | null
    phone: string | null
    email: string | null
    company: string | null
    custom_fields: Record<string, string>
  } | null
  created_at: string
  updated_at: string
}

export function serializeDeal(row: Record<string, unknown>): ApiDeal {
  const pipeline = row.pipeline as { id: string; name: string } | null
  const stage = row.stage as
    | { id: string; name: string; color: string | null; position: number }
    | null
  const rawContact = row.contact as Record<string, unknown> | null
  const contact: ApiDeal['contact'] = rawContact
    ? {
        id: rawContact.id as string,
        name: (rawContact.name as string | null) ?? null,
        phone: (rawContact.phone as string | null) ?? null,
        email: (rawContact.email as string | null) ?? null,
        company: (rawContact.company as string | null) ?? null,
        custom_fields: flattenCustomFields(rawContact),
      }
    : null
  return {
    id: row.id as string,
    title: (row.title as string) ?? '',
    // NUMERIC comes back as a string from PostgREST — normalize to number.
    value: Number(row.value ?? 0),
    currency: (row.currency as string | null) ?? null,
    status: (row.status as string | null) ?? null,
    notes: (row.notes as string | null) ?? null,
    ai_summary: (row.ai_summary as string | null) ?? null,
    expected_close_date: (row.expected_close_date as string | null) ?? null,
    contact_id: (row.contact_id as string | null) ?? null,
    conversation_id: (row.conversation_id as string | null) ?? null,
    pipeline_id: (row.pipeline_id as string | null) ?? null,
    stage_id: (row.stage_id as string | null) ?? null,
    pipeline: pipeline ? { id: pipeline.id, name: pipeline.name } : null,
    stage: stage
      ? { id: stage.id, name: stage.name, color: stage.color ?? null, position: stage.position }
      : null,
    contact,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  }
}

/** A pipeline with its ordered stages, for `GET /api/v1/pipelines`. */
export interface ApiPipeline {
  id: string
  name: string
  stages: { id: string; name: string; color: string | null; position: number }[]
  created_at: string
}

export const PIPELINE_SELECT =
  'id, name, created_at, pipeline_stages(id,name,color,position)'

export function serializePipeline(row: Record<string, unknown>): ApiPipeline {
  const stages =
    (row.pipeline_stages as
      | { id: string; name: string; color: string | null; position: number }[]
      | undefined) ?? []
  return {
    id: row.id as string,
    name: row.name as string,
    created_at: row.created_at as string,
    stages: stages
      .slice()
      .sort((a, b) => a.position - b.position)
      .map((s) => ({ id: s.id, name: s.name, color: s.color ?? null, position: s.position })),
  }
}

interface StagePipeline {
  id: string
  name: string
  pipeline_stages: { id: string; name: string; position: number }[] | null
}

export type ResolvedStage =
  | { ok: true; stageId: string; pipelineId: string }
  | { ok: false; error: string }

/**
 * Resolve "which stage" from a stage id or a stage name.
 *
 * Names are matched case- and accent-insensitively ("cotizado" finds
 * "Cotizado"). When several pipelines have a stage with that name the
 * deal's current pipeline wins; if it is still ambiguous we refuse and
 * list the options rather than move the deal somewhere unintended.
 */
export function resolveStage(
  pipelines: StagePipeline[],
  ref: string,
  currentPipelineId: string | null,
): ResolvedStage {
  const all = pipelines.flatMap((p) =>
    (p.pipeline_stages ?? []).map((s) => ({ ...s, pipeline: p })),
  )
  const byId = all.find((s) => s.id === ref)
  if (byId) return { ok: true, stageId: byId.id, pipelineId: byId.pipeline.id }

  const fold = (v: string) =>
    v
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim()
      .toLowerCase()
  const wanted = fold(ref)
  let matches = all.filter((s) => fold(s.name) === wanted)
  if (matches.length > 1 && currentPipelineId) {
    const own = matches.filter((s) => s.pipeline.id === currentPipelineId)
    if (own.length > 0) matches = own
  }
  if (matches.length === 1) {
    return { ok: true, stageId: matches[0].id, pipelineId: matches[0].pipeline.id }
  }

  const options = all
    .slice()
    .sort((a, b) => a.position - b.position)
    .map((s) => `"${s.name}" (${s.pipeline.name}, id ${s.id})`)
    .join(', ')
  return {
    ok: false,
    error:
      matches.length > 1
        ? `Stage '${ref}' exists in more than one pipeline; pass its stage_id. Stages: ${options}.`
        : `Unknown stage '${ref}'. Stages: ${options || 'none'}.`,
  }
}
