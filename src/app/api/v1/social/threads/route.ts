// ============================================================
// GET /api/v1/social/threads — social inbox threads, most recently
// active first. Scope: social:read.
//
// A thread is either a direct-message conversation (kind "dm") or a
// top-level comment with its replies (kind "comment").
//
// Filters: ?platform=facebook|instagram|youtube|tiktok
//          ?kind=dm|comment   ?status=open|done   ?unread=true
// Paging:  ?limit= (1–100) and ?cursor= (meta.next_cursor).
// ============================================================

import { after } from 'next/server';

import { requireApiKey } from '@/lib/auth/api-context';
import { okList, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { syncSocialAccounts } from '@/lib/social/service';
import { listSocialThreads } from '@/lib/social/store';

export const maxDuration = 60;

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'social:read');
    const q = new URL(request.url).searchParams;
    const db = supabaseAdmin();
    try {
      const { threads, nextBefore } = await listSocialThreads(db, ctx.accountId, {
        platform: q.get('platform'),
        kind: q.get('kind'),
        status: q.get('status'),
        unread: q.get('unread') === 'true',
        before: q.get('cursor'),
        limit: Number(q.get('limit')) || 50,
      });
      // Keep polled networks (YouTube / TikTok comments) fresh for
      // integrations that never open the dashboard.
      const accountId = ctx.accountId;
      after(() =>
        syncSocialAccounts(db, { accountId, minAgeMs: 120_000 }).catch((err) =>
          console.error('[social] background sync failed:', err),
        ),
      );
      return okList(threads, nextBefore);
    } catch (err) {
      console.error('[api/v1/social/threads]', err);
      return fail('internal', 'Failed to list social threads', 500);
    }
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
