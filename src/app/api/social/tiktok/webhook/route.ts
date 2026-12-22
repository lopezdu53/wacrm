// ============================================================
// POST /api/social/tiktok/webhook — TikTok direct messages
// (events im_receive_msg / im_send_msg), signed with the app secret
// in the `Tiktok-Signature` header.
// ============================================================

import { NextResponse, after } from 'next/server';

import { supabaseAdmin } from '@/lib/flows/admin-client';
import { handleTikTokWebhook } from '@/lib/social/service';
import { verifyTikTokSignature } from '@/lib/social/tiktok';

export const maxDuration = 60;

export async function POST(request: Request) {
  const raw = await request.text();
  const ok = verifyTikTokSignature(
    raw,
    request.headers.get('tiktok-signature'),
    process.env.TIKTOK_APP_SECRET,
  );
  if (!ok) return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  after(() =>
    handleTikTokWebhook(supabaseAdmin(), body).catch((err) =>
      console.error('[social/tiktok] webhook failed:', err),
    ),
  );
  return NextResponse.json({ ok: true });
}
