// ============================================================
// GET /api/social/oauth/[provider]/callback — the network sends the
// admin back here with a `code`; swap it for tokens and store the
// account. Always ends on Settings → Redes sociales with a result.
// ============================================================

import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { getBaseUrl } from '@/lib/http/base-url';
import { connectTikTok, connectYouTube } from '@/lib/social/service';
import { exchangeTikTokCode, registerTikTokWebhook } from '@/lib/social/tiktok';
import { exchangeYouTubeCode } from '@/lib/social/youtube';

export const maxDuration = 60;

export async function GET(
  request: Request,
  { params }: { params: Promise<{ provider: string }> },
) {
  let ctx;
  try {
    ctx = await requireRole('admin');
  } catch (err) {
    return toErrorResponse(err);
  }
  const { provider } = await params;
  const base = getBaseUrl(request);
  const done = (key: 'social_ok' | 'social_error', msg: string) =>
    NextResponse.redirect(`${base}/settings?tab=social&${key}=${encodeURIComponent(msg)}`);

  const q = new URL(request.url).searchParams;
  // Google sends `code`; TikTok sends `auth_code` (and `code` too).
  const code = q.get('auth_code') ?? q.get('code');
  const state = q.get('state');
  const expected = (await cookies()).get(`social_oauth_${provider}`)?.value;
  if (q.get('error')) {
    return done('social_error', q.get('error_description') ?? q.get('error') ?? 'Cancelado');
  }
  if (!code || !state || !expected || state !== expected) {
    return done('social_error', 'La autorización no se pudo verificar. Intenta de nuevo.');
  }

  const redirectUri = `${base}/api/social/oauth/${provider}/callback`;
  const db = supabaseAdmin();
  try {
    if (provider === 'youtube') {
      const name = await connectYouTube(
        db,
        ctx.accountId,
        await exchangeYouTubeCode(code, redirectUri),
      );
      return done('social_ok', `YouTube conectado: ${name}`);
    }
    if (provider === 'tiktok') {
      const name = await connectTikTok(
        db,
        ctx.accountId,
        await exchangeTikTokCode(code, redirectUri),
      );
      // Best effort: comments still work if TikTok refuses this.
      await registerTikTokWebhook(`${base}/api/social/tiktok/webhook`).catch((err) =>
        console.warn('[social/tiktok] webhook registration failed:', err.message),
      );
      return done('social_ok', `TikTok conectado: ${name}`);
    }
    return NextResponse.json({ error: 'Unknown provider' }, { status: 404 });
  } catch (err) {
    console.error(`[social/oauth/${provider}]`, err);
    return done('social_error', (err as Error).message);
  }
}
