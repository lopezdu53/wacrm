// ============================================================
// /api/social/accounts — connected social accounts (dashboard,
// cookie session).
//
//   GET     list + which networks this deployment is configured for
//   POST    { action: "meta-discover", token }          → pages
//           { action: "meta-connect", token, pageIds }  → connect
//           { action: "sync" }                          → poll now
//   DELETE  ?id=…  disconnect (threads are removed with it)
//
// YouTube and TikTok connect through /api/social/oauth/<provider>.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { getBaseUrl } from '@/lib/http/base-url';
import { discoverMetaPages } from '@/lib/social/meta';
import {
  SocialError,
  connectMetaPages,
  syncSocialAccounts,
} from '@/lib/social/service';
import { loadSocialAccounts, serializeAccount } from '@/lib/social/store';
import { tiktokConfigured } from '@/lib/social/tiktok';
import { youtubeConfigured } from '@/lib/social/youtube';

export const maxDuration = 60;

function failure(err: unknown) {
  if (err instanceof SocialError) {
    return NextResponse.json({ error: err.message }, { status: err.status });
  }
  console.error('[social/accounts]', err);
  return NextResponse.json(
    { error: (err as Error).message || 'Error inesperado' },
    { status: 502 },
  );
}

export async function GET(request: Request) {
  let ctx;
  try {
    ctx = await requireRole('agent');
  } catch (err) {
    return toErrorResponse(err);
  }
  try {
    const accounts = await loadSocialAccounts(supabaseAdmin(), ctx.accountId);
    const base = getBaseUrl(request);
    return NextResponse.json({
      accounts: accounts.map(serializeAccount),
      setup: {
        meta: {
          webhookUrl: `${base}/api/social/meta/webhook`,
          verifyTokenSet: Boolean(process.env.SOCIAL_WEBHOOK_VERIFY_TOKEN),
          appSecretSet: Boolean(process.env.META_APP_SECRET),
        },
        youtube: {
          configured: youtubeConfigured(),
          redirectUri: `${base}/api/social/oauth/youtube/callback`,
        },
        tiktok: {
          configured: tiktokConfigured(),
          redirectUri: `${base}/api/social/oauth/tiktok/callback`,
          webhookUrl: `${base}/api/social/tiktok/webhook`,
        },
      },
    });
  } catch (err) {
    return failure(err);
  }
}

export async function POST(request: Request) {
  let ctx;
  try {
    ctx = await requireRole('admin');
  } catch (err) {
    return toErrorResponse(err);
  }
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const token = typeof body?.token === 'string' ? body.token.trim() : '';
  try {
    if (body?.action === 'sync') {
      return NextResponse.json({
        results: await syncSocialAccounts(supabaseAdmin(), { accountId: ctx.accountId }),
      });
    }
    if (!token) {
      return NextResponse.json({ error: 'Falta el token de Meta' }, { status: 400 });
    }
    if (body?.action === 'meta-discover') {
      const pages = await discoverMetaPages(token);
      return NextResponse.json({
        // Never send the page tokens to the browser.
        pages: pages.map((p) => ({
          id: p.id,
          name: p.name,
          instagram: p.instagram?.username ?? (p.instagram ? p.instagram.id : null),
        })),
      });
    }
    if (body?.action === 'meta-connect') {
      const pageIds = Array.isArray(body.pageIds)
        ? body.pageIds.filter((v): v is string => typeof v === 'string')
        : [];
      if (pageIds.length === 0) {
        return NextResponse.json({ error: 'Elige al menos una página' }, { status: 400 });
      }
      return NextResponse.json({
        connected: await connectMetaPages(supabaseAdmin(), ctx.accountId, token, pageIds),
      });
    }
    return NextResponse.json({ error: 'Acción desconocida' }, { status: 400 });
  } catch (err) {
    return failure(err);
  }
}

export async function DELETE(request: Request) {
  let ctx;
  try {
    ctx = await requireRole('admin');
  } catch (err) {
    return toErrorResponse(err);
  }
  const id = new URL(request.url).searchParams.get('id');
  if (!id) return NextResponse.json({ error: 'Falta id' }, { status: 400 });
  const { error } = await supabaseAdmin()
    .from('social_accounts')
    .delete()
    .eq('id', id)
    .eq('account_id', ctx.accountId);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
