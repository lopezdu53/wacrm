// ============================================================
// /api/social/threads/[id] — one social thread (dashboard).
//
//   GET    thread + messages; opening it marks it read
//   POST   { text }            reply on the network
//   PATCH  { status }          "open" | "done"
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { SocialError, replyToThread } from '@/lib/social/service';
import {
  listThreadMessages,
  loadSocialAccounts,
  loadThread,
  serializeThread,
} from '@/lib/social/store';

export const maxDuration = 60;

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Ctx) {
  let ctx;
  try {
    ctx = await requireRole('agent');
  } catch (err) {
    return toErrorResponse(err);
  }
  const { id } = await params;
  const db = supabaseAdmin();
  const thread = await loadThread(db, ctx.accountId, id);
  if (!thread) return NextResponse.json({ error: 'No encontrada' }, { status: 404 });
  if (thread.unread_count > 0) {
    await db.from('social_threads').update({ unread_count: 0 }).eq('id', id);
    thread.unread_count = 0;
  }
  const accounts = new Map(
    (await loadSocialAccounts(db, ctx.accountId)).map((a) => [a.id, a]),
  );
  return NextResponse.json({
    thread: serializeThread(thread, accounts),
    messages: await listThreadMessages(db, id),
  });
}

export async function POST(request: Request, { params }: Ctx) {
  let ctx;
  try {
    ctx = await requireRole('agent');
  } catch (err) {
    return toErrorResponse(err);
  }
  const { id } = await params;
  const body = (await request.json().catch(() => null)) as { text?: unknown } | null;
  try {
    const result = await replyToThread(supabaseAdmin(), {
      accountId: ctx.accountId,
      threadId: id,
      text: typeof body?.text === 'string' ? body.text : '',
      sentBy: ctx.userId,
    });
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof SocialError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error('[social/reply]', err);
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}

export async function PATCH(request: Request, { params }: Ctx) {
  let ctx;
  try {
    ctx = await requireRole('agent');
  } catch (err) {
    return toErrorResponse(err);
  }
  const { id } = await params;
  const body = (await request.json().catch(() => null)) as { status?: unknown } | null;
  if (body?.status !== 'open' && body?.status !== 'done') {
    return NextResponse.json({ error: 'status debe ser open o done' }, { status: 400 });
  }
  const { error } = await supabaseAdmin()
    .from('social_threads')
    .update({
      status: body.status,
      ...(body.status === 'done' ? { unread_count: 0 } : {}),
    })
    .eq('id', id)
    .eq('account_id', ctx.accountId);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
