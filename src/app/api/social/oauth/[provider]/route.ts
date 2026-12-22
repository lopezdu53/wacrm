// ============================================================
// GET /api/social/oauth/[provider] — start connecting YouTube or
// TikTok: send the admin to the network's consent screen.
//
// A random `state` is kept in an httpOnly cookie and checked by the
// callback, so the code cannot be planted by another site.
// ============================================================

import crypto from 'node:crypto';
import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getBaseUrl } from '@/lib/http/base-url';
import { tiktokAuthUrl, tiktokConfigured } from '@/lib/social/tiktok';
import { youtubeAuthUrl, youtubeConfigured } from '@/lib/social/youtube';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ provider: string }> },
) {
  try {
    await requireRole('admin');
  } catch (err) {
    return toErrorResponse(err);
  }
  const { provider } = await params;
  const base = getBaseUrl(request);
  const back = (msg: string) =>
    NextResponse.redirect(
      `${base}/settings?tab=social&social_error=${encodeURIComponent(msg)}`,
    );

  const state = crypto.randomBytes(24).toString('hex');
  const redirectUri = `${base}/api/social/oauth/${provider}/callback`;
  let target: string;
  if (provider === 'youtube') {
    if (!youtubeConfigured()) {
      return back('Faltan GOOGLE_CLIENT_ID y GOOGLE_CLIENT_SECRET en el servidor.');
    }
    target = youtubeAuthUrl(redirectUri, state);
  } else if (provider === 'tiktok') {
    if (!tiktokConfigured()) {
      return back('Faltan TIKTOK_APP_ID y TIKTOK_APP_SECRET en el servidor.');
    }
    target = tiktokAuthUrl(redirectUri, state);
  } else {
    return NextResponse.json({ error: 'Unknown provider' }, { status: 404 });
  }

  const res = NextResponse.redirect(target);
  res.cookies.set(`social_oauth_${provider}`, state, {
    httpOnly: true,
    secure: base.startsWith('https://'),
    sameSite: 'lax',
    path: '/api/social/oauth',
    maxAge: 600,
  });
  return res;
}
