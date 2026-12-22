// ============================================================
// GET /api/social/threads — the social inbox list (dashboard).
//
// Filters: ?platform= ?kind=dm|comment ?status=open|done ?before=
// Each call also nudges the polled networks (YouTube / TikTok
// comments) in the background, at most once every two minutes per
// account, so the inbox stays fresh without an external cron.
// ============================================================

import { NextResponse, after } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { syncSocialAccounts } from '@/lib/social/service';
import { listSocialThreads } from '@/lib/social/store';

export const maxDuration = 60;

export async function GET(request: Request) {
  let ctx;
  try {
    ctx = await requireRole('agent');
  } catch (err) {
    return toErrorResponse(err);
  }
  const q = new URL(request.url).searchParams;
  const db = supabaseAdmin();
  try {
    const result = await listSocialThreads(db, ctx.accountId, {
      platform: q.get('platform'),
      kind: q.get('kind'),
      status: q.get('status'),
      before: q.get('before'),
      limit: Number(q.get('limit')) || 50,
    });
    const accountId = ctx.accountId;
    after(() =>
      syncSocialAccounts(db, { accountId, minAgeMs: 120_000 }).catch((err) =>
        console.error('[social] background sync failed:', err),
      ),
    );
    return NextResponse.json(result);
  } catch (err) {
    console.error('[social/threads]', err);
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
