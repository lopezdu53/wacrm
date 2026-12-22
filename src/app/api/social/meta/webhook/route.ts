// ============================================================
// /api/social/meta/webhook — Facebook page + Instagram events
// (Messenger and Instagram DMs, comments on posts).
//
// Configure this URL in the Meta app for the "Page" and "Instagram"
// webhook objects. Separate from /api/whatsapp/webhook, which keeps
// handling the WhatsApp Business object.
//
//   GET   subscription check — hub.verify_token must equal
//         SOCIAL_WEBHOOK_VERIFY_TOKEN
//   POST  signed with the app secret (META_APP_SECRET, same variable
//         the WhatsApp webhook uses; comma-separate several apps)
//
// Acks at once and processes after the response: Meta retries, and
// eventually unsubscribes, a webhook that answers slowly.
// ============================================================

import { timingSafeEqual } from 'node:crypto';
import { NextResponse, after } from 'next/server';

import { supabaseAdmin } from '@/lib/flows/admin-client';
import { handleMetaWebhook } from '@/lib/social/service';
import { verifyMetaWebhookSignature } from '@/lib/whatsapp/webhook-signature';

export const maxDuration = 60;

export async function GET(request: Request) {
  const q = new URL(request.url).searchParams;
  const expected = process.env.SOCIAL_WEBHOOK_VERIFY_TOKEN;
  const supplied = q.get('hub.verify_token') ?? '';
  const challenge = q.get('hub.challenge');
  if (!expected || q.get('hub.mode') !== 'subscribe' || !challenge) {
    return NextResponse.json({ error: 'Verification failed' }, { status: 403 });
  }
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return NextResponse.json({ error: 'Verification failed' }, { status: 403 });
  }
  return new NextResponse(challenge, { status: 200 });
}

export async function POST(request: Request) {
  const raw = await request.text();
  if (!verifyMetaWebhookSignature(raw, request.headers.get('x-hub-signature-256'))) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  after(() =>
    handleMetaWebhook(supabaseAdmin(), body).catch((err) =>
      console.error('[social/meta] webhook failed:', err),
    ),
  );
  return NextResponse.json({ ok: true });
}
