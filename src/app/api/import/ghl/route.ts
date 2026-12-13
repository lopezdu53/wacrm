// ============================================================
// POST /api/import/ghl — import WhatsApp history from GoHighLevel.
//
// Dashboard endpoint (cookie session, admin+). Driven by the
// Settings → "Import history" screen, which calls it in a loop:
//
//   { action: "list", token, locationId }
//       → { chats: [{ id, name, phone }] }
//   { action: "import", token, channel, targetConfigId, chat, cursor }
//       → one page (≤100 messages) of one chat:
//         { imported, alreadyThere, media, mediaFailed, nextCursor }
//
// Small steps keep every request short and make the import resumable:
// closing the tab loses nothing, and running it again only adds what
// is missing. The GHL token is used for the request and never stored.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { resolveAuditUserId } from '@/lib/api/v1/contacts';
import {
  GhlError,
  importGhlMessagesPage,
  listGhlWhatsAppChats,
} from '@/lib/import/ghl';

export const maxDuration = 300;

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

export async function POST(request: Request) {
  let ctx;
  try {
    ctx = await requireRole('admin');
  } catch (err) {
    return toErrorResponse(err);
  }

  const body = (await request.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  if (!body) {
    return NextResponse.json({ error: 'Solicitud inválida' }, { status: 400 });
  }

  const token = str(body.token);
  if (!token) {
    return NextResponse.json(
      { error: 'Falta el token de GoHighLevel' },
      { status: 400 },
    );
  }

  try {
    if (body.action === 'list') {
      const locationId = str(body.locationId);
      if (!locationId) {
        return NextResponse.json(
          { error: 'Falta el Location ID de GoHighLevel' },
          { status: 400 },
        );
      }
      return NextResponse.json({
        chats: await listGhlWhatsAppChats(token, locationId),
      });
    }

    if (body.action === 'import') {
      const chat = body.chat as Record<string, unknown> | null;
      const chatId = str(chat?.id);
      if (!chatId) {
        return NextResponse.json({ error: 'Falta el chat' }, { status: 400 });
      }

      const db = supabaseAdmin();

      // The destination number must be one of this account's.
      const targetConfigId = str(body.targetConfigId) || null;
      if (targetConfigId) {
        const { data: cfg } = await db
          .from('whatsapp_config')
          .select('id')
          .eq('id', targetConfigId)
          .eq('account_id', ctx.accountId)
          .maybeSingle();
        if (!cfg) {
          return NextResponse.json(
            { error: 'El número de destino no pertenece a esta cuenta' },
            { status: 400 },
          );
        }
      }

      const result = await importGhlMessagesPage({
        db,
        accountId: ctx.accountId,
        ownerUserId: await resolveAuditUserId(db, ctx.accountId),
        token,
        chat: {
          id: chatId,
          name: str(chat?.name) || null,
          phone: str(chat?.phone) || null,
        },
        channelDigits: str(body.channel).replace(/\D/g, ''),
        targetConfigId,
        cursor: str(body.cursor) || null,
      });
      return NextResponse.json(result);
    }

    return NextResponse.json({ error: 'Acción desconocida' }, { status: 400 });
  } catch (err) {
    if (err instanceof GhlError) {
      const hint =
        err.status === 401 || err.status === 403
          ? ' Revisa el token y sus permisos (View Conversations, View Conversation Messages, View Contacts) y el Location ID.'
          : '';
      return NextResponse.json(
        { error: `GoHighLevel: ${err.message}.${hint}` },
        { status: 502 },
      );
    }
    console.error('[import/ghl] failed:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Error inesperado' },
      { status: 500 },
    );
  }
}
