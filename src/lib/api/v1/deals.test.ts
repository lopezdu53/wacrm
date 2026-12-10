import { describe, expect, it } from 'vitest'

import { resolveStage } from './deals'

const pipelines = [
  {
    id: 'p1',
    name: 'Ventas',
    pipeline_stages: [
      { id: 's1', name: 'New Lead', position: 0 },
      { id: 's2', name: 'Cotizado', position: 1 },
      { id: 's3', name: 'Won', position: 2 },
    ],
  },
  {
    id: 'p2',
    name: 'Postventa',
    pipeline_stages: [{ id: 's9', name: 'Won', position: 0 }],
  },
]

describe('resolveStage', () => {
  it('finds a stage by id or by name, ignoring case and accents', () => {
    expect(resolveStage(pipelines, 's2', null)).toEqual({
      ok: true,
      stageId: 's2',
      pipelineId: 'p1',
    })
    expect(resolveStage(pipelines, ' cotizádo ', null)).toEqual({
      ok: true,
      stageId: 's2',
      pipelineId: 'p1',
    })
  })

  it('prefers the deal\'s own pipeline for a repeated name', () => {
    expect(resolveStage(pipelines, 'won', 'p2')).toEqual({
      ok: true,
      stageId: 's9',
      pipelineId: 'p2',
    })
  })

  it('refuses an ambiguous or unknown stage and lists the options', () => {
    const ambiguous = resolveStage(pipelines, 'Won', null)
    expect(ambiguous.ok).toBe(false)
    const unknown = resolveStage(pipelines, 'Perdido', 'p1')
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) expect(unknown.error).toContain('Cotizado')
  })
})
