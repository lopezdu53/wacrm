// ============================================================
// One-off history import from GoHighLevel (GHL / LeadConnector).
//
// Moves the WhatsApp chats of ONE business number out of GHL and into
// the inbox: same contacts, same messages in their original order and
// with their original timestamps, and the attachments copied into our
// own storage (GHL's links stop working when the account is closed).
//
// It is an import of the past, not live traffic, so it deliberately
// bypasses the inbound pipeline: no flows, no automations, no AI, no
// push, no webhooks, no unread badges — and nothing is ever sent.
//
// Safe to re-run: every row is keyed by the message's WhatsApp id
// (or its GHL id), so a second pass only adds what is missing.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe';
import {
  canonicalContactKey,
  isWhatsAppHandleKey,
  sanitizePhoneForMeta,
} from '@/lib/whatsapp/phone-utils';
import { findOrCreateConversationForContact } from '@/lib/whatsapp/resolve-conversation';

const GHL_BASE = 'https://services.leadconnectorhq.com';
const GHL_VERSION = '2021-04-15';
const CHAT_MEDIA_BUCKET = 'chat-media';
/** Matches the bucket's own limit (migration 056). */
const MAX_MEDIA_BYTES = 64 * 1024 * 1024;
const MEDIA_CONCURRENCY = 4;
/** GHL's numeric code for a WhatsApp message. */
const GHL_TYPE_WHATSAPP = 19;

export class GhlError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'GhlError';
  }
}

async function ghlGet<T>(
  token: string,
  path: string,
  query: Record<string, string | number | undefined>,
): Promise<T> {
  const url = new URL(GHL_BASE + path);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined) url.searchParams.set(k, String(v));
  }
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Version: GHL_VERSION,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(30_000),
    });
    // GHL rate-limits bursts; back off and retry a few times.
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      continue;
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as {
        message?: string;
      } | null;
      throw new GhlError(
        body?.message || `GoHighLevel respondió ${res.status}`,
        res.status,
      );
    }
    return (await res.json()) as T;
  }
}

// ---- conversations ------------------------------------------

interface GhlConversation {
  id: string;
  contactId?: string;
  fullName?: string | null;
  contactName?: string | null;
  phone?: string | null;
  lastMessageType?: string | null;
  messageTypes?: number[] | null;
  sort?: number[];
}

export interface GhlChat {
  id: string;
  name: string | null;
  phone: string | null;
}

/**
 * Every conversation in the location that has ever carried a WhatsApp
 * message. (Which number each message used is checked per message in
 * `importGhlMessagesPage` — a conversation can mix channels.)
 */
export async function listGhlWhatsAppChats(
  token: string,
  locationId: string,
): Promise<GhlChat[]> {
  const chats: GhlChat[] = [];
  const seen = new Set<string>();
  let after: number | undefined;

  // Hard stop far above any real account, so a paging bug cannot spin.
  for (let page = 0; page < 500; page++) {
    const res = await ghlGet<{ conversations?: GhlConversation[] }>(
      token,
      '/conversations/search',
      {
        locationId,
        limit: 100,
        sortBy: 'last_message_date',
        sort: 'desc',
        startAfterDate: after,
      },
    );
    const batch = res.conversations ?? [];
    for (const c of batch) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      const hasWhatsApp =
        (c.messageTypes ?? []).includes(GHL_TYPE_WHATSAPP) ||
        c.lastMessageType === 'TYPE_WHATSAPP';
      if (!hasWhatsApp) continue;
      chats.push({
        id: c.id,
        name: c.fullName?.trim() || c.contactName?.trim() || null,
        phone: c.phone?.trim() || null,
      });
    }
    const last = batch[batch.length - 1]?.sort?.[0];
    if (batch.length < 100 || last === undefined || last === after) break;
    after = last;
  }
  return chats;
}

// ---- messages -----------------------------------------------

export interface GhlMessage {
  id: string;
  altId?: string | null;
  body?: string | null;
  direction?: string | null;
  status?: string | null;
  messageType?: string | null;
  dateAdded?: string | null;
  from?: string | null;
  to?: string | null;
  attachments?: string[] | null;
}

const digits = (v: string | null | undefined) => (v ?? '').replace(/\D/g, '');

/**
 * Is this message a WhatsApp message that travelled through the given
 * business number? `channelDigits` empty = any WhatsApp number.
 *
 * The business side is `from` on outbound and `to` on inbound. Some
 * rows carry a label there instead of a number ("Steel Group"); those
 * cannot belong to a different number, so they are kept.
 */
export function isMessageOnChannel(
  m: GhlMessage,
  channelDigits: string,
): boolean {
  if (m.messageType !== 'TYPE_WHATSAPP') return false;
  if (!channelDigits) return true;
  const ours = digits(m.direction === 'inbound' ? m.to : m.from);
  if (ours.length < 7) return true;
  return ours.endsWith(channelDigits) || channelDigits.endsWith(ours);
}

type MediaKind = 'image' | 'audio' | 'video' | 'document';

const KIND_BY_EXT: Record<string, MediaKind> = {
  jpg: 'image', jpeg: 'image', png: 'image', webp: 'image', gif: 'image',
  ogg: 'audio', oga: 'audio', opus: 'audio', mp3: 'audio', m4a: 'audio',
  aac: 'audio', amr: 'audio', wav: 'audio',
  mp4: 'video', '3gp': 'video', mov: 'video', webm: 'video',
};

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  gif: 'image/gif', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', amr: 'audio/amr',
  wav: 'audio/wav', mp4: 'video/mp4', '3gp': 'video/3gpp',
  mov: 'video/quicktime', webm: 'video/webm', pdf: 'application/pdf',
};

/** File name + extension + kind, read off an attachment URL. */
export function describeAttachment(url: string): {
  fileName: string;
  ext: string;
  kind: MediaKind;
} {
  let path = url;
  try {
    path = decodeURIComponent(new URL(url).pathname);
  } catch {
    // Not a parseable URL — fall through with the raw string.
  }
  const fileName = path.split('/').pop() || 'archivo';
  const ext = /\.[a-z0-9]{1,5}$/i.test(fileName)
    ? fileName.split('.').pop()!.toLowerCase()
    : 'bin';
  return { fileName, ext, kind: KIND_BY_EXT[ext] ?? 'document' };
}

/** Our delivery states, from GHL's. */
export function mapStatus(m: GhlMessage): string {
  if (m.direction === 'inbound') return 'delivered';
  switch (m.status) {
    case 'read':
      return 'read';
    case 'delivered':
      return 'delivered';
    case 'failed':
    case 'undelivered':
      return 'failed';
    default:
      return 'sent';
  }
}

/** Only fetch attachments from ordinary public https hosts. */
function isFetchableAttachment(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (host === 'localhost' || !host.includes('.')) return false;
    if (/^[\d.]+$/.test(host) || host.includes(':')) return false;
    if (host.endsWith('.internal') || host.endsWith('.local')) return false;
    return true;
  } catch {
    return false;
  }
}

async function copyAttachment(
  db: SupabaseClient,
  accountId: string,
  url: string,
  objectName: string,
  ext: string,
): Promise<string | null> {
  if (!isFetchableAttachment(url)) return null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) return null;
    if (Number(res.headers.get('content-length') ?? 0) > MAX_MEDIA_BYTES) {
      return null;
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length === 0 || bytes.length > MAX_MEDIA_BYTES) return null;

    const headerType = res.headers.get('content-type')?.split(';')[0].trim();
    const contentType =
      MIME_BY_EXT[ext] ||
      (headerType && headerType !== 'application/octet-stream'
        ? headerType
        : 'application/octet-stream');

    const path = `account-${accountId}/ghl/${objectName}.${ext}`;
    const { error } = await db.storage
      .from(CHAT_MEDIA_BUCKET)
      .upload(path, bytes, { upsert: true, contentType });
    if (error) {
      console.error('[import/ghl] upload failed:', error.message);
      return null;
    }
    return db.storage.from(CHAT_MEDIA_BUCKET).getPublicUrl(path).data.publicUrl;
  } catch (err) {
    console.error('[import/ghl] attachment copy failed:', err);
    return null;
  }
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

/** One message row to be, before its attachment is copied. */
export interface PlannedRow {
  messageId: string;
  ghlId: string;
  senderType: 'customer' | 'agent';
  status: string;
  createdAt: string;
  text: string | null;
  attachment: { url: string; objectName: string } | null;
}

/**
 * Turn GHL messages into inbox rows. A GHL message with several
 * attachments becomes several rows (the inbox shows one file per
 * bubble); the text travels with the first one.
 */
export function planRows(
  messages: GhlMessage[],
  channelDigits: string,
): PlannedRow[] {
  const rows: PlannedRow[] = [];
  for (const m of messages) {
    if (!isMessageOnChannel(m, channelDigits)) continue;
    const text = m.body?.trim() || null;
    const attachments = (m.attachments ?? []).filter(
      (u): u is string => typeof u === 'string' && u.length > 0,
    );
    if (!text && attachments.length === 0) continue;

    const when = m.dateAdded ? new Date(m.dateAdded) : null;
    if (!when || Number.isNaN(when.getTime())) continue;

    const baseId = m.altId?.trim() || `ghl:${m.id}`;
    const common = {
      ghlId: m.id,
      senderType: (m.direction === 'inbound' ? 'customer' : 'agent') as
        | 'customer'
        | 'agent',
      status: mapStatus(m),
    };

    if (attachments.length === 0) {
      rows.push({
        ...common,
        messageId: baseId,
        createdAt: when.toISOString(),
        text,
        attachment: null,
      });
      continue;
    }
    attachments.forEach((url, i) => {
      rows.push({
        ...common,
        messageId: i === 0 ? baseId : `${baseId}#${i}`,
        // Keep multi-file messages in their original order.
        createdAt: new Date(when.getTime() + i).toISOString(),
        text: i === 0 ? text : null,
        attachment: { url, objectName: `${m.id}-${i}` },
      });
    });
  }
  return rows;
}

/**
 * The key the contact is stored under: its phone number, or — for a
 * customer who writes without sharing a number — the WhatsApp user id
 * GHL shows in its place ("CO.1234…"), kept as a handle key so the
 * whole chat still lands on one contact.
 */
export function resolveContactKey(
  chat: { phone: string | null },
  messages: GhlMessage[],
): string {
  const customerSide = messages
    .filter((m) => m.messageType === 'TYPE_WHATSAPP')
    .map((m) => (m.direction === 'inbound' ? m.from : m.to)?.trim() ?? '')
    .filter(Boolean);

  for (const raw of [chat.phone ?? '', ...customerSide]) {
    if (isWhatsAppHandleKey(raw)) continue;
    const phone = sanitizePhoneForMeta(raw);
    if (phone.length >= 7 && phone.length <= 15) return phone;
  }
  for (const raw of customerSide) {
    const key = canonicalContactKey(raw);
    if (key && isWhatsAppHandleKey(key)) return key;
  }
  return '';
}

export interface ImportPageArgs {
  db: SupabaseClient;
  accountId: string;
  ownerUserId: string;
  token: string;
  chat: GhlChat;
  /** Digits of the business number to keep, e.g. "573224579799". */
  channelDigits: string;
  /** Number in wacrm the chats belong to; null = not connected yet. */
  targetConfigId: string | null;
  /** `lastMessageId` from the previous page; null for the first. */
  cursor: string | null;
}

export interface ImportPageResult {
  imported: number;
  alreadyThere: number;
  media: number;
  mediaFailed: number;
  nextCursor: string | null;
}

const MISSING_ATTACHMENT = '[Adjunto no disponible en GoHighLevel]';

export async function importGhlMessagesPage(
  args: ImportPageArgs,
): Promise<ImportPageResult> {
  const { db, accountId, chat } = args;
  const result: ImportPageResult = {
    imported: 0,
    alreadyThere: 0,
    media: 0,
    mediaFailed: 0,
    nextCursor: null,
  };

  const page = await ghlGet<{
    messages?: {
      messages?: GhlMessage[];
      nextPage?: boolean;
      lastMessageId?: string;
    };
  }>(args.token, `/conversations/${encodeURIComponent(chat.id)}/messages`, {
    limit: 100,
    lastMessageId: args.cursor ?? undefined,
  });
  const messages = page.messages?.messages ?? [];
  if (page.messages?.nextPage && page.messages.lastMessageId) {
    result.nextCursor = page.messages.lastMessageId;
  }

  const planned = planRows(messages, args.channelDigits);
  if (planned.length === 0) return result;

  // ---- contact ----------------------------------------------
  const phone = resolveContactKey(chat, messages);
  if (!phone) {
    throw new Error('El chat no tiene un número de teléfono válido en GoHighLevel');
  }

  let contactId: string;
  const existing = await findExistingContact(db, accountId, phone);
  if (existing) {
    contactId = existing.id;
  } else {
    const { data: created, error } = await db
      .from('contacts')
      .insert({
        account_id: accountId,
        user_id: args.ownerUserId,
        phone,
        name: chat.name || phone,
      })
      .select('id')
      .single();
    if (created) {
      contactId = created.id as string;
    } else if (isUniqueViolation(error)) {
      const raced = await findExistingContact(db, accountId, phone);
      if (!raced) throw new Error('No se pudo crear el contacto');
      contactId = raced.id;
    } else {
      throw new Error(`No se pudo crear el contacto: ${error?.message ?? ''}`);
    }
  }

  const conversationId = await findOrCreateConversationForContact(
    db,
    accountId,
    contactId,
    args.ownerUserId,
    args.targetConfigId,
  );

  // ---- skip what an earlier run already stored ---------------
  const { data: present } = await db
    .from('messages')
    .select('message_id')
    .eq('conversation_id', conversationId)
    .in(
      'message_id',
      planned.map((r) => r.messageId),
    );
  const have = new Set((present ?? []).map((r) => r.message_id as string));
  const fresh = planned.filter((r) => !have.has(r.messageId));
  result.alreadyThere = planned.length - fresh.length;
  if (fresh.length === 0) return result;

  // ---- copy attachments, build rows --------------------------
  interface Row {
    conversation_id: string;
    sender_type: 'customer' | 'agent';
    message_id: string;
    status: string;
    created_at: string;
    content_type: string;
    content_text: string | null;
    media_url: string | null;
  }
  const rows = await mapLimit(fresh, MEDIA_CONCURRENCY, async (r): Promise<Row> => {
    const base = {
      conversation_id: conversationId,
      sender_type: r.senderType,
      message_id: r.messageId,
      status: r.status,
      created_at: r.createdAt,
    };
    if (!r.attachment) {
      return { ...base, content_type: 'text', content_text: r.text, media_url: null };
    }
    const info = describeAttachment(r.attachment.url);
    const url = await copyAttachment(
      db,
      accountId,
      r.attachment.url,
      r.attachment.objectName,
      info.ext,
    );
    if (!url) {
      result.mediaFailed++;
      return {
        ...base,
        content_type: 'text',
        content_text: [r.text, MISSING_ATTACHMENT].filter(Boolean).join('\n'),
        media_url: null,
      };
    }
    result.media++;
    return {
      ...base,
      content_type: info.kind,
      // A document bubble shows its text as the file name.
      content_text: r.text ?? (info.kind === 'document' ? info.fileName : null),
      media_url: url,
    };
  });

  const { error: batchErr } = await db.from('messages').insert(rows);
  if (!batchErr) {
    result.imported = rows.length;
  } else {
    // One bad row (or a duplicate from a parallel run) must not sink
    // the page: fall back to inserting one at a time.
    for (const row of rows) {
      const { error } = await db.from('messages').insert(row);
      if (!error) result.imported++;
      else if (isUniqueViolation(error)) result.alreadyThere++;
      else console.error('[import/ghl] insert failed:', error.message);
    }
  }

  // ---- conversation preview ---------------------------------
  // Only ever move the preview forward: a chat that kept going in
  // wacrm after the import must keep its real last message.
  const newest = rows.reduce((a, b) => (a.created_at > b.created_at ? a : b));
  const { data: conv } = await db
    .from('conversations')
    .select('last_message_at')
    .eq('id', conversationId)
    .maybeSingle();
  const current = conv?.last_message_at
    ? new Date(conv.last_message_at as string).getTime()
    : 0;
  if (new Date(newest.created_at).getTime() > current) {
    await db
      .from('conversations')
      .update({
        last_message_text: newest.content_text || `[${newest.content_type}]`,
        last_message_at: newest.created_at,
      })
      .eq('id', conversationId);
  }

  return result;
}
