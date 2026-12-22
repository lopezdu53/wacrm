// ============================================================
// POST /api/v1/social/threads/{id}/reply — answer a social thread
// on its network. Scope: social:write.
//
//   { "text": "…" }
//
// A "dm" thread gets a direct message; a "comment" thread gets a
// public reply under the comment. Text only.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { SocialError, replyToThread } from '@/lib/social/service';

export const maxDuration = 60;

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireApiKey(request, 'social:write');
    const { id } = await params;
    const body = (await request.json().catch(() => null)) as { text?: unknown } | null;
    if (typeof body?.text !== 'string' || !body.text.trim()) {
      return fail('bad_request', '`text` is required', 400);
    }
    try {
      return ok(
        await replyToThread(supabaseAdmin(), {
          accountId: ctx.accountId,
          threadId: id,
          text: body.text,
        }),
        201,
      );
    } catch (err) {
      if (err instanceof SocialError) {
        const code =
          err.status === 404 ? 'not_found' : err.status === 502 ? 'network_error' : 'bad_request';
        return fail(code, err.message, err.status);
      }
      console.error('[api/v1/social/reply]', err);
      return fail('internal', 'Failed to send reply', 500);
    }
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
