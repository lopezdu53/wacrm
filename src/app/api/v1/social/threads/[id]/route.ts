// ============================================================
// /api/v1/social/threads/{id}
//
//   GET    thread + its messages, oldest first   (social:read)
//   PATCH  { status: "open" | "done" }           (social:write)
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  listThreadMessages,
  loadSocialAccounts,
  loadThread,
  serializeThread,
} from '@/lib/social/store';

type Ctx = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Ctx) {
  try {
    const ctx = await requireApiKey(request, 'social:read');
    const { id } = await params;
    const db = supabaseAdmin();
    try {
      const thread = await loadThread(db, ctx.accountId, id);
      if (!thread) return fail('not_found', 'Social thread not found', 404);
      const accounts = new Map(
        (await loadSocialAccounts(db, ctx.accountId)).map((a) => [a.id, a]),
      );
      return ok({
        ...serializeThread(thread, accounts),
        messages: await listThreadMessages(db, id),
      });
    } catch (err) {
      console.error('[api/v1/social/threads/:id]', err);
      return fail('internal', 'Failed to read social thread', 500);
    }
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

export async function PATCH(request: Request, { params }: Ctx) {
  try {
    const ctx = await requireApiKey(request, 'social:write');
    const { id } = await params;
    const body = (await request.json().catch(() => null)) as { status?: unknown } | null;
    if (body?.status !== 'open' && body?.status !== 'done') {
      return fail('bad_request', '`status` must be "open" or "done"', 400);
    }
    const db = supabaseAdmin();
    const thread = await loadThread(db, ctx.accountId, id);
    if (!thread) return fail('not_found', 'Social thread not found', 404);
    const { error } = await db
      .from('social_threads')
      .update({
        status: body.status,
        ...(body.status === 'done' ? { unread_count: 0 } : {}),
      })
      .eq('id', id);
    if (error) return fail('internal', 'Failed to update social thread', 500);
    return ok({ id, status: body.status });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
