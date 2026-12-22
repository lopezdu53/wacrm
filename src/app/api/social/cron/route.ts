// ============================================================
// GET /api/social/cron — poll YouTube and TikTok comments for every
// account. Optional: the inbox already refreshes them while someone
// has it open (and so does the API); schedule this only to keep
// comments arriving when nobody is looking, e.g. every 5 minutes.
//
// Auth: `x-cron-secret: $AUTOMATION_CRON_SECRET`, like the other
// cron endpoints.
// ============================================================

import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/flows/admin-client';
import { syncSocialAccounts } from '@/lib/social/service';

export const maxDuration = 300;

export async function GET(request: Request) {
  const expected = process.env.AUTOMATION_CRON_SECRET;
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 });
  }
  const a = Buffer.from(request.headers.get('x-cron-secret') ?? '');
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return NextResponse.json({
    results: await syncSocialAccounts(supabaseAdmin(), { minAgeMs: 60_000 }),
  });
}
